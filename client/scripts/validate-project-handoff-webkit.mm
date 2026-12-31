#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// Detached WebView, local fixture and ephemeral website data only.
@interface HandoffReview : NSObject <WKNavigationDelegate>
@property NSURL *fixture;
@end

@implementation HandoffReview
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    decision([action.request.URL isEqual:self.fixture] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    NSString *checks = @R"js(
        const assert = (ok, message) => { if (!ok) throw Error(message); };
        const wait = async (label, test, timeout = 9000) => {
          const end = Date.now() + timeout;
          while (Date.now() < end) {
            const value = test();
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          throw Error('Timeout: ' + label);
        };
        const find = selector => document.querySelector(selector);
        const get = selector => wait(selector, () => find(selector));
        const key = (input, key) => input.dispatchEvent(new KeyboardEvent('keydown', {key,code:key,bubbles:true,cancelable:true}));
        const fill = (input, text) => {
          input.focus();
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, text);
          input.dispatchEvent(new Event('input', {bubbles:true}));
        };
        const errors = [];
        window.addEventListener('error', e => errors.push(e.message));
        window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));

        (await wait('项目群', () => find('.session-header [aria-label="项目群"]'), 60000)).click();
        const editor = '.project-conversation__editor textarea';
        const draft = await get(editor);
        const width = find('.project-conversation').getBoundingClientRect().width;
        for (const [action, caret] of [['Backspace',8], ['Delete',3]]) {
          fill(draft,'看看，@Echo你好');
          const mark = await get('.project-conversation__highlights mark');
          assert(mark.textContent === '@Echo', '提及识别');
          draft.setSelectionRange(caret, caret);
          // Synthetic keydown has no default editing action. Let WebKit delete the range chosen by the app.
          assert(key(draft,action) && draft.selectionStart === 3 && draft.selectionEnd === 8, action + ' 整体选中');
          assert(document.execCommand('delete'), action + ' WebKit 删除');
          await wait(action + ' 保留相邻中文', () => draft.value === '看看，你好' && !find('.project-conversation__highlights mark'));
        }

        const paste = file => {
          const transfer = new DataTransfer();
          transfer.items.add(file);
          const event = new ClipboardEvent('paste', {clipboardData:transfer,bubbles:true,cancelable:true});
          assert(event.clipboardData?.files.length === 1, '合成文件 ' + file.name);
          draft.dispatchEvent(event);
          assert(event.defaultPrevented, '处理粘贴 ' + file.name);
        };
        const canvas = document.createElement('canvas');
        canvas.getContext('2d').fillText('测试截图', 20, 40);
        paste(new File([await new Promise(resolve => canvas.toBlob(resolve))], '评审截图.png', {type:'image/png'}));
        const preview = await get('.project-chat-drafts [aria-label="预览评审截图.png"] img');
        await preview.decode();
        paste(new File(['%PDF-1.4'], '评审稿.pdf', {type:'application/pdf'}));
        await get('.project-chat-drafts [aria-label="移除评审稿.pdf"]');
        const drafts = () => document.querySelectorAll('.project-chat-draft').length;
        assert(drafts() === 2, '两份待发送附件');

        (await get('[aria-label="打开项目文件"]')).click();
        const tabs = '.project-file-tabs [role=tab]';
        const tab = label => [...document.querySelectorAll(tabs)].find(el => el.textContent.includes(label));
        const selected = label => tab(label)?.getAttribute('aria-selected') === 'true';
        await wait('项目文档', () => selected('项目文档'));
        tab('群聊文件').click();
        await wait('群聊文件', () => selected('群聊文件') && find('[aria-label="转为项目文档 周末活动复盘.pdf"]'));
        tab('任务成果').click();
        await wait('任务成果', () => selected('任务成果') && find('.project-files-pane:not([hidden])')?.textContent.includes('暂无任务成果'));
        key(tab('任务成果'),'Escape');
        await wait('关闭项目文件', () => !find(tabs));

        (await get('[aria-label="操作 Echo 的消息"]')).click();
        (await wait('交办菜单', () => [...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent.includes('交给 Echo 执行')))).click();
        const task = await get('.project-handoff textarea');
        fill(task,'请整理成一页 Word 活动复盘。');
        const source = await get('.project-handoff [aria-label="周末活动复盘.pdf"]');
        source.click();
        await wait('勾选任务来源', () => source.checked);
        key(task,'Escape');
        await wait('关闭交办', () => !find('.project-handoff'));
        assert(find(editor).value === '看看，你好' && drafts() === 2, '群草稿未保留');
        assert(find('.project-conversation').getBoundingClientRect().width === width, '群宽度变化');
        const writes = ['createAssignments','createTask','sendConversationMessage','promoteChatFile','claimTask'];
        assert(window.reviewCalls.length && !window.reviewCalls.some(call => writes.includes(call.args?.action)
          || ['agent_new_session','org_bind_project_session'].includes(call.command)), '意外写入或启动会话');
        assert(!errors.length, errors.join('\n'));
        return 'PASS WKWebView ' + innerWidth + ' @Echo 前后删除、图片与 PDF 粘贴、三个文件页签、取消交办和草稿保留';
    )js";
    [view callAsyncJavaScript:checks arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id value, NSError *error) {
        if (error) { NSLog(@"%@",error); exit(1); }
        puts([value UTF8String]);
        exit(0);
    }];
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3 || atoi(argv[1]) < 1 || atoi(argv[1]) > 65535) return 2;
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        BOOL narrow = strcmp(argv[2], "dark") == 0;
        HandoffReview *review = [HandoffReview new];
        review.fixture = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%d/__ui-review?surface=project-task&linked=1&discussionScopes=1&groupSettings&chatFiles&handoff&documentPlan&theme=%@", atoi(argv[1]), narrow ? @"dark" : @"light"]];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        if (@available(macOS 14.0, *)) config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
        WKWebView *view = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, narrow ? 420 : 1440, narrow ? 650 : 900) configuration:config];
        view.navigationDelegate = review;
        [view loadRequest:[NSURLRequest requestWithURL:review.fixture]];
        [NSApp run];
        return 1;
    }
}
