import AppKit
import WebKit

final class FocusReviewWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

// Native input is delivered only to this process-owned, non-persistent fixture.
final class FocusReview: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    let view: WKWebView
    let window: NSWindow
    let base: String
    let output: URL
    let previousApp = NSWorkspace.shared.frontmostApplication
    let cases = ["theme=light&font=13", "theme=dark&font=13", "theme=light&font=18", "theme=dark&font=18"]
    var index = 0
    var serial = 0
    var results: [[String: Any]] = []

    init(base: String, output: URL) {
        self.base = base; self.output = output
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        window = FocusReviewWindow(contentRect: NSRect(x: screen.minX + 16, y: screen.maxY - 800, width: 1280, height: 800), styleMask: .borderless, backing: .buffered, defer: false)
        super.init()
        config.userContentController.add(self, name: "focusReview")
        window.contentView = view
        view.autoresizingMask = [.width, .height]
        view.navigationDelegate = self
    }
    func close() {
        let owned = NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier
        window.orderOut(nil)
        if owned { previousApp?.activate(options: []) }
    }
    func fail(_ message: String) -> Never {
        fputs("Native focus failed: \(message)\n", stderr)
        close(); exit(1)
    }
    func start() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(view)
        next()
    }
    func next() {
        if index == cases.count {
            do { try JSONSerialization.data(withJSONObject: results, options: [.prettyPrinted, .sortedKeys]).write(to: output.appendingPathComponent("native-focus.json")) }
            catch { fail(String(describing: error)) }
            print("Native focus passed: \(results.count) theme/font configurations; owned mouse and keyboard events.")
            close(); exit(0)
        }
        window.setContentSize(NSSize(width: index < 2 ? 1280 : 1024, height: index < 2 ? 800 : 680))
        view.load(URLRequest(url: URL(string: base + "/__ui-review?" + cases[index])!))
    }
    func mouse(_ type: NSEvent.EventType, x: Double, y: Double) {
        let point = NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y)
        serial += 1
        guard let event = NSEvent.mouseEvent(with: type, location: view.convert(point, to: nil), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: serial, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else { fail("Cannot create owned mouse event") }
        window.sendEvent(event)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let data = message.body as? [String: Any], let action = data["action"] as? String else { fail("Invalid native message") }
        if action == "click", let x = data["x"] as? Double, let y = data["y"] as? Double, let token = data["token"] as? Int {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0, x < view.bounds.width, y < view.bounds.height else { fail("Click outside owned WebView") }
            mouse(.leftMouseDown, x: x, y: y)
            mouse(.leftMouseUp, x: x, y: y)
            acknowledge(token)
        } else if action == "key", let code = data["code"] as? UInt16, let characters = data["characters"] as? String, let token = data["token"] as? Int {
            // The click established WebKit's internal content responder.
            // Replacing it with the outer WKWebView would blur the DOM menu.
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) else { fail("Cannot create owned key event") }
                window.sendEvent(event)
            }
            acknowledge(token)
        } else if action == "done" {
            results.append(data)
            view.takeSnapshot(with: nil) { image, error in
                guard let image = image, let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) else { self.fail(String(describing: error)) }
                do { try png.write(to: self.output.appendingPathComponent("native-focus-\(self.index).png")) } catch { self.fail(String(describing: error)) }
                self.index += 1; self.next()
            }
        } else { fail(String(describing: data["error"] ?? "Unknown native action")) }
    }
    func acknowledge(_ token: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            self.view.evaluateJavaScript("window.focusReviewResolvers[\(token)]?.()") { _, error in if let error = error { self.fail(String(describing: error)) } }
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript(#"""
        void (async () => {
          const report = data => window.webkit.messageHandlers.focusReview.postMessage(data);
          const assert = (ok, message) => { if (!ok) throw Error(message); };
          const wait = async test => { const until = Date.now() + 60000; while (!test()) { if (Date.now() > until) throw Error('Focus fixture timed out'); await new Promise(r => setTimeout(r, 40)); } };
          window.focusReviewResolvers = {}; let token = 0;
          const input = data => new Promise(resolve => { const id = ++token; window.focusReviewResolvers[id] = () => { delete window.focusReviewResolvers[id]; resolve(); }; report({...data,token:id}); });
          const click = async element => { assert(element, 'Missing click target'); element.scrollIntoView({block:'center'}); const r=element.getBoundingClientRect(); await input({action:'click',x:r.x+r.width/2,y:r.y+r.height/2}); };
          const key = (code, characters) => input({action:'key',code,characters});
          const button = text => [...document.querySelectorAll('button')].find(e => e.textContent.trim() === text);
          const trigger = () => document.querySelector('button[aria-label="更多工具"]');
          const first = () => document.querySelector('[role="menuitem"]');
          const checks = [];
          let stage = 'initial render';
          const focus = keyboard => {
            const element = document.activeElement, style = getComputedStyle(element);
            const visible = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
            assert(element.tagName === 'BUTTON', 'Functional button focus lost');
            assert(document.documentElement.dataset.inputModality === (keyboard ? 'keyboard' : 'pointer'), 'Input intent changed unexpectedly');
            assert(visible === keyboard, 'Unexpected native focus outline: '+style.outline);
            if(keyboard) { const rgb=style.outlineColor.match(/[\d.]+/g).slice(0,3).map(Number); assert(style.outlineWidth === '2px' && Math.max(...rgb)-Math.min(...rgb)<=30,'Keyboard indicator must be clear and neutral'); }
            return {label:element.textContent.trim(),outline:style.outline,mode:document.documentElement.dataset.inputModality};
          };
          try {
            await wait(() => trigger() && document.documentElement.dataset.inputModality);
            stage = 'pointer menu';
            await click(trigger()); await wait(() => first() === document.activeElement);
            checks.push(focus(false));
            await key(125,'\uF701'); checks.push(focus(true));
            await key(53,'\u001b'); await wait(() => !first()); assert(document.activeElement===trigger(),'Escape must return focus'); checks.push(focus(true));
            stage = 'keyboard menu';
            await key(125,'\uF701'); await wait(() => first()===document.activeElement); checks.push(focus(true));
            await key(53,'\u001b');
            stage = 'pointer dialog';
            await click(button('打开确认框')); await wait(() => document.querySelector('[role="dialog"] button:focus')); checks.push(focus(false));
            await key(53,'\u001b'); await wait(() => !document.querySelector('[role="dialog"]'));
            stage = 'keyboard dialog';
            await key(36,'\r'); await wait(() => document.querySelector('[role="dialog"] button:focus')); checks.push(focus(true));
            await key(53,'\u001b'); await wait(() => !document.querySelector('[role="dialog"]'));
            const field=document.querySelector('input[aria-label="名称"]'), resting=getComputedStyle(field).borderTopColor;
            await click(field);
            const s=getComputedStyle(field);
            assert(document.activeElement===field && s.borderTopWidth==='1px' && s.borderTopColor!==resting && s.outlineStyle==='none' && s.boxShadow==='none','Text field focus must use one visible border');
            checks.push({inputBorder:s.borderTop});
            report({action:'done',theme:document.documentElement.dataset.theme,font:new URLSearchParams(location.search).get('font'),checks});
          } catch(error) { report({action:'fail',error:String(error)+'\n'+error.stack+'\n'+JSON.stringify({stage,checks,mode:document.documentElement.dataset.inputModality,focused:document.activeElement?.outerHTML.slice(0,300),body:document.body.innerText.slice(0,500)})}); }
        })();
        """#) { _, error in if let error = error { self.fail(String(describing: error)) } }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail(error.localizedDescription) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("WebKit content process terminated") }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let review = FocusReview(base: CommandLine.arguments[1], output: URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true))
Timer.scheduledTimer(withTimeInterval: 210, repeats: false) { _ in review.fail("Native focus review timed out") }
review.start(); app.run()
