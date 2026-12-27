import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.[jt]sx?$/.test(path) && !/\.(?:test|spec)\./.test(path) ? [path] : [];
  });
}

function commandNames(argument, checker) {
  if (ts.isStringLiteralLike(argument)) return [argument.text];
  if (ts.isParenthesizedExpression(argument) || ts.isAsExpression(argument) || ts.isSatisfiesExpression(argument)) {
    return commandNames(argument.expression, checker);
  }
  if (ts.isConditionalExpression(argument)) {
    return [...commandNames(argument.whenTrue, checker), ...commandNames(argument.whenFalse, checker)];
  }
  if (ts.isElementAccessExpression(argument) && ts.isIdentifier(argument.expression)) {
    const declaration = checker.getSymbolAtLocation(argument.expression)?.valueDeclaration;
    const initializer = declaration && ts.isVariableDeclaration(declaration)
      && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer;
    // Only resolve the finite static values of a const-asserted dispatch table.
    if (initializer && ts.isAsExpression(initializer) && initializer.type.getText() === "const"
        && ts.isObjectLiteralExpression(initializer.expression) && initializer.expression.properties.length) {
      return initializer.expression.properties.flatMap(property =>
        ts.isPropertyAssignment(property) ? commandNames(property.initializer, checker) : [null]);
    }
  }
  return [null];
}

function importedInvoke(expression, checker) {
  if (ts.isIdentifier(expression)) {
    const declaration = checker.getSymbolAtLocation(expression)?.declarations?.[0];
    return declaration && ts.isImportSpecifier(declaration)
      && (declaration.propertyName ?? declaration.name).text === "invoke"
      && declaration.parent.parent.parent.moduleSpecifier.text === "@tauri-apps/api/core";
  }
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === "invoke") {
    const declaration = checker.getSymbolAtLocation(expression.expression)?.declarations?.[0];
    return declaration && ts.isNamespaceImport(declaration)
      && declaration.parent.parent.moduleSpecifier.text === "@tauri-apps/api/core";
  }
  return false;
}

function scanCommands() {
  const files = sources("src").filter(file => {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
    return source.statements.some(statement => ts.isImportDeclaration(statement)
      && statement.moduleSpecifier.text === "@tauri-apps/api/core");
  });
  const program = ts.createProgram(files, { allowJs: true, noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve });
  const checker = program.getTypeChecker();
  const calls = [];
  const unresolved = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    function visit(node) {
      if (ts.isCallExpression(node) && importedInvoke(node.expression, checker)) {
        const argument = node.arguments[0];
        const commands = argument ? commandNames(argument, checker) : [null];
        if (commands.includes(null)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          unresolved.push(`${file}:${line + 1} ${argument?.getText(source) ?? "(missing argument)"}`);
        }
        for (const command of commands) if (command !== null) calls.push({ file, command });
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { calls, unresolved };
}

function missingCommands(calls, registered) {
  return calls.flatMap(({ file, command }) => registered.has(command)
    ? [] : [`${file.replaceAll("\\", "/")}: ${command}`]);
}

it("reports IPC paths consistently on Windows and POSIX", () => {
  const call = { file: "src\\lib\\project-reminders.ts", command: "desktop_project_remind" };
  expect(missingCommands([call], new Set())).toEqual(["src/lib/project-reminders.ts: desktop_project_remind"]);
});

it("checks direct and statically enumerable frontend Tauri commands against the host", { timeout: 30_000 }, () => {
  const host = readFileSync("src-tauri/src/lib.rs", "utf8");
  const handler = host.match(/\.invoke_handler\(tauri::generate_handler!\[([\s\S]*?)^\s*\]\)/m)?.[1];
  expect(handler, "production command handler must be found").toBeDefined();
  const commands = [...handler.matchAll(/^\s*(?:\w+::)*(\w+),\s*$/gm)].map(match => match[1]);
  const registered = new Set(commands);
  expect(registered.size, "duplicate command names shadow IPC endpoints").toBe(commands.length);
  const { calls, unresolved } = scanCommands();
  expect(calls.length, "guard must inspect actual IPC calls").toBeGreaterThan(0);
  expect(unresolved, "new dispatch shapes need an explicit scanner rule").toEqual([]);
  expect(missingCommands(calls, registered)).toEqual([]);

  // These registrations must fail the guard if removed from the real host list.
  for (const [file, command] of [
    ["src/lib/project-reminders.ts", "desktop_project_remind"],
    ["src/lib/project-reminders.ts", "weixin_project_remind"],
    ["src/lib/project-conversation.ts", "project_conversation_edit"],
    ["src/lib/project-conversation.ts", "project_conversation_retract"],
  ]) {
    const reduced = new Set(commands.filter(name => name !== command));
    expect(missingCommands(calls, reduced)).toContain(`${file}: ${command}`);
  }
});
