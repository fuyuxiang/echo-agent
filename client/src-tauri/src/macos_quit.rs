use objc2::{
    class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool, ClassBuilder, Sel},
    sel, MainThreadMarker,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};

type QuitRequest = Box<dyn Fn() -> bool + Send + Sync>;

static REQUEST_QUIT: OnceLock<QuitRequest> = OnceLock::new();
static REPLY_PENDING: AtomicBool = AtomicBool::new(false);

fn application(_: MainThreadMarker) -> Retained<AnyObject> {
    // Install and reply only after Tao has created its NSApplication subclass.
    unsafe { msg_send![class!(NSApplication), sharedApplication] }
}

extern "C-unwind" fn application_should_terminate(_: &AnyObject, _: Sel, _: &AnyObject) -> usize {
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_LATER: usize = 2;
    if REPLY_PENDING.swap(true, Ordering::AcqRel) {
        return TERMINATE_CANCEL;
    }
    if REQUEST_QUIT.get().is_some_and(|request| request()) {
        TERMINATE_LATER
    } else {
        REPLY_PENDING.store(false, Ordering::Release);
        TERMINATE_CANCEL
    }
}

/// Add the quit decision to the existing Tao delegate. AppKit sends Dock Quit
/// directly to NSApplication, outside Tauri's preventable ExitRequested path.
pub(crate) fn install(
    request: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<(), &'static str> {
    let marker =
        MainThreadMarker::new().ok_or("AppKit quit installation requires its main thread")?;
    let app = application(marker);
    let delegate: Option<Retained<AnyObject>> = unsafe { msg_send![&*app, delegate] };
    let delegate = delegate.ok_or("Tao did not install the AppKit delegate")?;
    let original = delegate.class();
    let selector = sel!(applicationShouldTerminate:);
    if original.instance_method(selector).is_some() {
        return Err("AppKit delegate already handles termination requests");
    }
    let mut subclass = ClassBuilder::new(c"EchoAgentQuitDelegate", original)
        .ok_or("Could not extend the AppKit delegate")?;
    unsafe {
        subclass.add_method(
            selector,
            application_should_terminate as extern "C-unwind" fn(_, _, _) -> _,
        );
    }
    let subclass = subclass.register();
    if subclass.instance_size() != original.instance_size() {
        return Err("AppKit delegate subclass changed the instance layout");
    }
    REQUEST_QUIT
        .set(Box::new(request))
        .map_err(|_| "AppKit quit handler is already installed")?;
    // The delegate stays retained and keeps Tao's ivars and all its existing
    // callbacks. Reassign it so AppKit refreshes its optional-method cache.
    unsafe {
        let _: () = msg_send![&*app, setDelegate: Option::<&AnyObject>::None];
        AnyObject::set_class(&delegate, subclass);
        let _: () = msg_send![&*app, setDelegate: Some(&*delegate)];
    }
    Ok(())
}

pub(crate) fn reply(proceed: bool) {
    let marker = MainThreadMarker::new().expect("AppKit quit replies require its main thread");
    if REPLY_PENDING.swap(false, Ordering::AcqRel) {
        let app = application(marker);
        let _: () =
            unsafe { msg_send![&*app, replyToApplicationShouldTerminate: Bool::new(proceed)] };
    }
}
