import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';

// Route a real Save panel to an isolated reviewer workspace. A process ID,
// the native Save controls, the proposed filename, and the destination must
// all match before activating the native Save button.
export function confirmNativeProjectSave({ pid, home, cwd, filename }, run = execFileSync) {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Invalid owned application PID');
  assert(/^\/private\/tmp\/echo-native-review-project-[A-Za-z0-9_-]+$/.test(home), 'Invalid private project home');
  assert.equal(cwd, `${home}/workspaces/default`, 'Only the isolated reviewer workspace may receive the document');
  assert(typeof filename === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(filename), 'Invalid review document name');
  for (const path of [home, `${home}/workspaces`, cwd]) {
    const info = lstatSync(path);
    assert(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid()
      && !(info.mode & 0o077) && realpathSync(path) === path, 'Save workspace must be ordinary, private, and owned');
  }
  const destination = `${cwd}/${filename}`;
  assert(!lstatSync(destination, { throwIfNoEntry: false }), 'Refusing to overwrite an existing review file');
  const script = `JSON.stringify((${saveInOwnedPanel.toString()})(${JSON.stringify({ pid, cwd, filename, destination, homeName: home.split('/').at(-1) })}))`;
  let value;
  try { value = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 }); }
  catch (error) { throw new Error(String(error.stderr || error.message).trim()); }
  const result = JSON.parse(value.trim());
  if (result.waiting === true && result.selected !== true) return false;
  assert(result.selected === true && result.pid === pid && result.destination === destination, 'Unbound native Save result');
  return true;
}

function saveInOwnedPanel({ pid, cwd, filename, destination, homeName }) {
  ObjC.import('AppKit');
  const events = Application('System Events');
  const processes = events.applicationProcesses;
  const index = processes.unixId().indexOf(pid);
  if (index < 0) return { waiting: true };
  const owner = processes.at(index);
  const get = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  const verifyOwner = () => {
    if (owner.unixId() !== pid || owner.name().toLowerCase() !== 'echoagent') throw new Error('Native reviewer process identity changed');
  };
  verifyOwner();
  const sheets = window => get(() => window?.sheets(), []) ?? [];
  const windowsAndSheets = () => owner.windows().flatMap(window => [window, ...sheets(window).flatMap(sheet => [sheet, ...sheets(sheet)])]);
  const exactFile = panel => get(() => panel.textFields().some(field => field.value() === filename
    && ['Save As:', '存储为：', '存储为:', '另存为：', '另存为:', '儲存為：', '儲存為:'].includes(field.name())), false);
  const save = panel => get(() => panel.buttons().find(button => ['Save', '保存', '存储', '儲存'].includes(button.name())), undefined);
  const locations = panel => get(() => panel?.popUpButtons(), []) ?? [];
  const currentPanel = () => {
    const panels = windowsAndSheets().filter(panel => ['AXSheet', 'AXDialog', 'AXWindow'].includes(get(() => panel.role(), ''))
      && exactFile(panel) && save(panel)
      && (get(() => panel.name(), '') === '保存组织文档' || locations(panel).some(button => get(() =>
        ['Where:', '位置：', '位置:', '儲存位置：'].includes(button.name()) || button.value() === 'default', false))));
    if (panels.length > 1) throw new Error('Multiple matching native Save panels');
    return panels[0];
  };
  const initialPanel = currentPanel();
  if (!initialPanel) return { waiting: true };
  const frontPid = () => Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
  const requireFront = reason => {
    verifyOwner();
    if (frontPid() !== pid) throw new Error(`Native reviewer lost focus while ${reason}`);
  };
  const until = (read, reason) => {
    for (let attempt = 0; attempt < 24; attempt++) {
      requireFront(reason);
      const value = read();
      if (value) return value;
      delay(.1);
    }
    throw new Error(reason);
  };
  owner.frontmost = true;
  $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid).activateWithOptions(3);
  for (let i = 0; i < 15 && frontPid() !== pid; i++) delay(.1);
  const goToFolder = () => sheets(currentPanel() ?? initialPanel).find(sheet => get(() =>
    sheet.role() === 'AXSheet' && (sheet.textFields().length || sheet.comboBoxes().length), false));
  const locationAtDestination = () => !goToFolder() && locations(currentPanel()).find(button => get(() => button.value() === 'default', false));
  const verifyBreadcrumb = location => {
    requireFront('checking the private path menu');
    location.click();
    const pathItems = until(() => get(() => {
      const items = location.menus()[0].menuItems().map(item => item.name());
      return items.length ? items : undefined;
    }, undefined), 'Save panel path menu unavailable');
    const leaf = pathItems.indexOf('default');
    const matches = leaf >= 0 && pathItems[leaf + 1] === 'workspaces' && pathItems[leaf + 2] === homeName;
    requireFront('closing the private path menu');
    events.keyCode(53);
    return matches;
  };
  const saveVerifiedFile = () => {
    const confirm = until(() => {
      const button = save(currentPanel());
      return locationAtDestination() && button?.enabled() ? button : undefined;
    }, 'Owned Save confirmation unavailable');
    requireFront('saving the private file');
    try { confirm.click(); } catch (error) {
      if (!/无效的索引|Invalid index|-1719/.test(String(error)) || currentPanel()) throw error;
    }
    return { selected: true, pid, destination };
  };

  const currentLocation = locationAtDestination();
  if (currentLocation && verifyBreadcrumb(currentLocation)) return saveVerifiedFile();

  requireFront('opening Go To Folder');
  events.keystroke('g', { using: ['command down', 'shift down'] });
  const addressPanel = until(goToFolder, 'Owned Go To Folder sheet unavailable');
  const address = get(() => addressPanel.comboBoxes()[0], undefined) ?? get(() => addressPanel.textFields()[0], undefined);
  if (!address) throw new Error('Owned Go To Folder input unavailable');
  requireFront('typing the private folder');
  address.focused = true;
  events.keystroke('a', { using: ['command down'] });
  events.keystroke(cwd);
  until(() => get(() => address.value(), '') === cwd, 'Go To Folder did not show the exact private path');
  const pathSegments = JSON.stringify(cwd.split('/').filter(Boolean));
  const exactSuggestion = () => get(() => goToFolder().scrollAreas()[0].tables()[0].rows().some(row => {
    const segments = row.uiElements().flatMap(cell => cell.uiElements())
      .filter(element => element.role() === 'AXList')
      .flatMap(list => list.staticTexts().map(part => part.name()));
    return JSON.stringify(segments) === pathSegments;
  }), false);
  delay(.4);
  requireFront('opening the private folder result');
  if (!exactSuggestion() && goToFolder() && address.value() === cwd && address.focused()) events.keyCode(36);
  const folderResult = until(() => locationAtDestination() ? 'arrived' : exactSuggestion() && 'match', 'Unable to verify the exact Go To Folder result');
  const confirmExactSuggestion = () => {
    requireFront('confirming the exact private folder result');
    if (!goToFolder() || address.value() !== cwd || !exactSuggestion()) throw new Error('The private folder result changed before confirmation');
    events.keyCode(36);
  };
  if (folderResult === 'match') {
    confirmExactSuggestion();
    delay(.65);
    // Some panels select the completed row on the first Return. Confirm it
    // again only while that same, fully verified result is still open.
    if (goToFolder() && exactSuggestion()) confirmExactSuggestion();
  }
  let location;
  try { location = until(locationAtDestination, 'Save panel did not select the private workspace'); }
  catch (error) {
    throw new Error(`${error.message}; ${JSON.stringify({ folderSheetOpen: Boolean(goToFolder()), exactFolderResult: exactSuggestion(),
      panels: windowsAndSheets().map(panel => ({ role: get(() => panel.role(), ''), hasSave: Boolean(save(panel)),
        expectedFilename: exactFile(panel), locationLabels: locations(panel).map(button => get(() => button.name(), '')) })) })}`);
  }
  if (goToFolder() || !exactFile(currentPanel())) throw new Error('Save panel did not return from the private folder');
  if (!verifyBreadcrumb(location)) throw new Error('Native Save destination differs from the review workspace');
  return saveVerifiedFile();
}
