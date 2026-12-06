import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Read only the graphical session flags, never account details or pixels.
export function readNativeReviewSession() {
  const script = 'ObjC.import("CoreGraphics"); var reviewSession = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())); JSON.stringify({ available: !!reviewSession, screenLocked: reviewSession ? reviewSession.CGSSessionScreenIsLocked === true : null, onConsole: reviewSession ? reviewSession.kCGSSessionOnConsoleKey === true : null, loginDone: reviewSession ? reviewSession.kCGSessionLoginDoneKey === true : null });';
  return JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 3000 }));
}

export function assertNativeReviewSessionUnlocked(readSession = readNativeReviewSession) {
  const session = readSession();
  assert(session?.screenLocked === false && session.onConsole === true && session.loginDone === true,
    'Native UI acceptance requires an unlocked macOS console session; no application was launched. Unlock locally and retry.');
}

export function activateNativeReviewWindow(pid) {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Only the runner-owned application PID may be activated');
  const script = `ObjC.import("AppKit"); var reviewOwner = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); Boolean(reviewOwner && typeof reviewOwner.activateWithOptions === "function" && reviewOwner.activateWithOptions(3));`;
  try {
    return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 3000 }).trim() === 'true';
  } catch { return false; }
}

// Capture only when a single eligible window belongs to the runner's process.
export function captureOwnedWindow(pid, path) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  const script = `ObjC.import('CoreGraphics'); ObjC.bindFunction('CGWindowListCopyWindowInfo',['id',['uint32','uint32']]); JSON.stringify(ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(1,0)).filter(w=>w.kCGWindowOwnerPID===${pid}&&w.kCGWindowLayer===0&&w.kCGWindowBounds.Width>=700).map(w=>w.kCGWindowNumber))`;
  const ids = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 5000 }));
  if (!Array.isArray(ids) || ids.length !== 1) return null;
  const [windowId] = ids;
  assert(Number.isSafeInteger(windowId) && windowId > 0);
  execFileSync('/usr/sbin/screencapture', ['-x', '-l', String(windowId), path], { timeout: 5000 });
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  return { path, ownerPid: pid, windowId, sha256 };
}
