# Browser and computer automation

In Desktop, use Browser Use for websites and Computer Use for native applications. The built-in office tools can generate documents directly.

## Choose a capability

| Goal | Capability | Example |
| --- | --- | --- |
| Read websites, fill forms, download files | Browser Use | Research public sources |
| Operate local graphical applications and save dialogs | Computer Use | Create and save a text document |
| Create Word, Excel, PDF, or PowerPoint files | Office tools | [Document generation](knowledge-memory.md) |

## Browser Use

Chrome, Edge, or Chromium must be detected. Each task has its own browser profile and download directory, without automatically inheriting your usual browser login. Deleting an automation task cleans up its profile.

Specify the site, action, and output. Side effects require separate backend confirmation. Uploads are limited to ordinary files in an authorized workspace and require disclosure confirmation. Password fields are omitted from structural snapshots and cannot receive tool input.

The controlled browser permits public HTTP/HTTPS destinations by default. Enable intranet access explicitly for a task when needed. Revocation invalidates existing connections. A task proxy checks actual destinations and redirects.

## Computer Use

Describe the application, action, and result explicitly:

> In TextEdit, create a plain-text document containing “Meeting notes”, save it to the Desktop as “meeting-notes.txt”, and verify the saved content.

Use Notepad on Windows. Explicit requests activate Computer Use; the tool menu is another entry point. Native macOS Accessibility or Windows UI Automation controls are preferred, with screen-coordinate fallback where available.

## Platform support

| Platform | Distribution | What Computer Use needs |
| --- | --- | --- |
| macOS | Desktop installer | Grant Accessibility and Screen Recording to the running app |
| Windows x64 | Desktop installer | An interactive desktop and successful screen capture and input checks |
| Linux X11 | Backend only | XTEST for simulated input |
| Wayland | Backend only | Global screen capture and input injection are disabled |

Desktop checks your device when the task runs. Take over at a lock screen, security prompt, or protected control, then resume the task.

## Execution and control

An explicitly authorized computer task runs continuously without step-by-step confirmation. Use “pause” or `/pause` and “continue saving” or `/resume`. Pausing, stopping, changing modes, and restarting revoke previous execution authorization. Restarted tasks require explicit resumption.

Computer Use operates with your system permissions. The task description sets the goal but provides no filesystem isolation. Check the target window before starting, then open the saved file or verify the page state.

Page text, native-control contents, and screenshots may be sent to the selected model. See [Data management](operations.md).
