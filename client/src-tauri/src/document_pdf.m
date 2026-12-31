// Embedded in the app executable. The parent supplies a sandboxed working
// directory and page numbers only. Never open links, annotations or actions.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <PDFKit/PDFKit.h>

static BOOL render(CGPDFPageRef page, NSUInteger number, NSUInteger *remaining) {
    if (!page) return NO;
    CGRect crop = CGPDFPageGetBoxRect(page, kCGPDFCropBox);
    int angle = CGPDFPageGetRotationAngle(page);
    if (angle % 90 != 0 || CGRectIsEmpty(crop) || !isfinite(crop.size.width) ||
        !isfinite(crop.size.height)) return NO;
    CGFloat width = angle % 180 ? crop.size.height : crop.size.width;
    CGFloat height = angle % 180 ? crop.size.width : crop.size.height;
    CGFloat scale = 1600.0 / MAX(width, height);
    if (!isfinite(scale)) return NO;
    size_t w = lround(width * scale);
    size_t h = lround(height * scale);
    if (!w || !h || w > 1600 || h > 1600) return NO;

    CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(NULL, w, h, 8, 4*w, rgb, (CGBitmapInfo)kCGImageAlphaNoneSkipLast);
    CGColorSpaceRelease(rgb);
    if (!context) return NO;
    CGRect bounds = CGRectMake(0, 0, w, h);
    CGContextSetRGBFillColor(context, 1, 1, 1, 1);
    CGContextFillRect(context, bounds);
    // Core Graphics centers smaller pages without enlarging them. Scale the
    // rotated crop box uniformly, leaving only fractional rounding space.
    CGFloat fit = MIN(w / width, h / height);
    CGContextTranslateCTM(context, (w - width * fit) / 2, (h - height * fit) / 2);
    CGContextScaleCTM(context, fit, fit);
    CGRect pageBounds = CGRectMake(0, 0, width, height);
    CGContextConcatCTM(context, CGPDFPageGetDrawingTransform(page, kCGPDFCropBox, pageBounds, 0, true));
    CGContextDrawPDFPage(context, page);
    CGImageRef image = CGBitmapContextCreateImage(context);
    CGContextRelease(context);
    if (!image) return NO;

    NSMutableData *png = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)png, CFSTR("public.png"), 1, NULL);
    if (dest) CGImageDestinationAddImage(dest, image, NULL);
    CGImageRelease(image);
    if (!dest) return NO;
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    if (!ok || png.length > 5 * 1024 * 1024 || png.length > *remaining) return NO;
    *remaining -= png.length;
    NSString *path = [NSString stringWithFormat:@"page-%lu.png", (unsigned long)number];
    return [png writeToFile:path options:NSDataWritingWithoutOverwriting error:NULL];
}

static BOOL extract(CGPDFDocumentRef pdf, NSArray<NSString *> *args) {
    if (CGPDFDocumentIsEncrypted(pdf)) return NO;
    size_t count = CGPDFDocumentGetNumberOfPages(pdf);
    if (!count || count > 10000) return NO;
    BOOL textOnly = [args[2] isEqualToString:@"--word-text"];
    BOOL word = textOnly || [args[2] isEqualToString:@"--word"];
    if (args.count > (word ? 15 : 14) || (word && args.count == 3)) return NO;
    // Only a rebuilt Writer document needs a text witness. Direct PDFs and
    // converted slides never have other pages' text extracted by this helper.
    PDFDocument *doc = word ? [[PDFDocument alloc] initWithURL:[NSURL fileURLWithPath:@"input.pdf"]] : nil;
    if (word && (!doc || doc.pageCount != count)) return NO;
    NSMutableString *pages = [NSMutableString string];
    for (size_t i = 0; i < count; i++) @autoreleasepool {
        NSString *text = word ? [doc pageAtIndex:i].string : nil;
        if (text) {
            if ([text containsString:@"\f"] || pages.length + text.length > 3 * 1024 * 1024) return NO;
            [pages appendString:text];
        }
        [pages appendString:@"\f"];
    }
    if (![[pages dataUsingEncoding:NSUTF8StringEncoding] writeToFile:@"pages.txt"
             options:NSDataWritingWithoutOverwriting error:NULL]) return NO;
    NSUInteger remaining = 12 * 1024 * 1024;
    for (NSUInteger i = word ? 3 : 2; i < args.count; i++) @autoreleasepool {
        NSInteger n = args[i].integerValue;
        if (n < 1) return NO;
        // Rust validates the count against the explicit selection or preview prefix.
        if (word && (size_t)n > count) continue;
        if ((size_t)n > count || (!textOnly && !render(CGPDFDocumentGetPage(pdf, n), n, &remaining))) return NO;
    }
    return YES;
}

int echo_document_pdf(void) {
    @autoreleasepool {
        NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
        if (args.count < 3 || args.count > 15) return 1;
        NSURL *url = [NSURL fileURLWithPath:@"input.pdf"];
        CGPDFDocumentRef pdf = CGPDFDocumentCreateWithURL((__bridge CFURLRef)url);
        if (!pdf) return 1;
        BOOL ok = extract(pdf, args);
        CGPDFDocumentRelease(pdf);
        return ok ? 0 : 1;
    }
}
