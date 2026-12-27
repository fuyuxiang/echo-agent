import AppKit
import WebKit

final class DocumentSelectionReview: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private let webView: WKWebView
    private let window: NSWindow
    private var eventNumber = 0

    init(url: URL) {
        let frame = NSRect(x: 10, y: 10, width: 1280, height: 900)
        let configuration = WKWebViewConfiguration()
        webView = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: configuration)
        window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        super.init()
        configuration.userContentController.add(self, name: "documentSelectionReview")
        window.contentView = webView
        webView.navigationDelegate = self
        window.orderFrontRegardless()
        window.makeFirstResponder(webView)
        webView.load(URLRequest(url: url))
    }

    func finish(error: String? = nil) -> Never {
        window.orderOut(nil)
        if let error {
            fputs("Word WKWebView selection failed: \(error)\n", stderr)
            exit(1)
        }
        print("Word WKWebView: native fit-width selection and inline rewrite passed.")
        exit(0)
    }

    private func mouse(_ type: NSEvent.EventType, at point: NSPoint) {
        let contentPoint = NSPoint(x: point.x, y: webView.isFlipped ? point.y : webView.bounds.height - point.y)
        eventNumber += 1
        guard let event = NSEvent.mouseEvent(with: type, location: webView.convert(contentPoint, to: nil), modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            eventNumber: eventNumber, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else {
            finish(error: "Cannot create an event for the fixture window")
        }
        NSApp.postEvent(event, atStart: false)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let request = message.body as? [String: Any], let action = request["action"] as? String else {
            finish(error: "Invalid fixture request")
        }
        if action == "done" { finish() }
        if action == "fail" { finish(error: request["error"] as? String ?? "Unknown fixture error") }
        guard action == "pointer",
            let from = request["from"] as? [Double], from.count == 2,
            let to = request["to"] as? [Double], to.count == 2,
            [from, to].allSatisfy({ webView.bounds.contains(NSPoint(x: $0[0], y: $0[1])) }) else {
            finish(error: "Pointer target outside the fixture window")
        }
        let start = NSPoint(x: from[0], y: from[1]), end = NSPoint(x: to[0], y: to[1])
        mouse(.leftMouseDown, at: start)
        if start != end {
            for index in 1...12 {
                DispatchQueue.main.asyncAfter(deadline: .now() + Double(index) * 0.025) {
                    let progress = CGFloat(index) / 12
                    self.mouse(.leftMouseDragged, at: NSPoint(x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress))
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.38) {
            self.mouse(.leftMouseUp, at: end)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                self.webView.evaluateJavaScript("window.documentSelectionPointerFinished()") { _, error in
                    if let error { self.finish(error: error.localizedDescription) }
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript(#"""
        void (async () => {
          const report = request => webkit.messageHandlers.documentSelectionReview.postMessage(request);
          const pointer = (from, to = from) => new Promise(resolve => {
            window.documentSelectionPointerFinished = resolve;
            report({ action: 'pointer', from, to });
          });
          const assert = (condition, description) => { if (!condition) throw new Error(description); };
          const wait = async (get, description) => {
            for (let attempt = 0; attempt < 240; attempt++) {
              const result = get();
              if (result) return result;
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error('Timed out waiting for ' + description);
          };
          try {
            const quote = '让每天的安排清晰、从容。';
            const paragraph = await wait(() => [...document.querySelectorAll('.document-editor[contenteditable=true] p')]
              .find(node => node.textContent === quote), 'editable Word paragraph');
            const canvas = paragraph.closest('.document-workbench__canvas');
            const zoom = Number(getComputedStyle(canvas).zoom);
            assert(zoom > 0 && zoom < 1, 'fixture must use fit-width zoom');
            const range = document.createRange();
            range.selectNodeContents(paragraph);
            const raw = range.getBoundingClientRect();
            const hitText = scale => paragraph.contains(document.elementFromPoint((raw.left + 1) * scale, (raw.top + raw.height / 2) * scale));
            const scale = hitText(1) ? 1 : zoom;
            assert(hitText(scale), 'native drag must start within the paragraph');
            const y = (raw.top + raw.height / 2) * scale;
            const action = () => [...document.querySelectorAll('.document-feedback button')]
              .find(button => button.textContent === '帮我修改' && getComputedStyle(button).visibility === 'visible');
            await pointer([raw.left * scale + 2, y]);
            assert(!action(), 'a caret alone must not show the selection action');
            await pointer([raw.left * scale + 0.5, y], [raw.right * scale - 0.5, y]);
            assert(getSelection().toString() === quote, 'native drag must select the entire line');
            const edit = await wait(action, 'selection action');
            const button = edit.getBoundingClientRect();
            assert(Math.min(Math.abs(button.top - raw.bottom * scale), Math.abs(raw.top * scale - button.bottom)) < 24,
              'the selection action must be next to the text');
            await pointer([button.left + button.width / 2, button.top + button.height / 2]);
            const input = await wait(() => document.querySelector('.document-feedback textarea'), 'inline instruction');
            assert(document.activeElement === input, 'the inline instruction must receive focus');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '让这句话更简洁');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const submit = await wait(() => document.querySelector('.document-feedback button[type=submit]:enabled'), 'enabled submit');
            submit.click();
            const call = await wait(() => window.documentReview.calls.find(call => call.command === 'inline_document_feedback'), 'inline rewrite');
            assert(call.args.edit.selectedText === quote, 'the rewrite must use the selected passage');
            assert(!document.querySelector('[data-testid=document-context]'), 'the instruction must stay in the document');
            window.documentReview.finishFeedback('让日程更清晰。');
            await wait(() => document.querySelector('.document-editor').textContent.includes('让日程更清晰。'), 'rewritten text');
            report({ action: 'done' });
          } catch (error) { report({ action: 'fail', error: String(error) }); }
        })();
        """#) { _, error in
            if let error { self.finish(error: error.localizedDescription) }
        }
    }
}

guard CommandLine.arguments.count == 2, let url = URL(string: CommandLine.arguments[1]) else {
    fatalError("Expected the isolated Word fixture URL")
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let review = DocumentSelectionReview(url: url)
Timer.scheduledTimer(withTimeInterval: 75, repeats: false) { _ in review.finish(error: "Native review timed out") }
app.run()
