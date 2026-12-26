import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const sourceRoot = resolve("src");
const experimentalRoot = join(sourceRoot, "experimental");

function productionSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return path === experimentalRoot || entry.name === "__tests__" ? [] : productionSources(path);
    }
    return /\.[jt]sx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

function resolveSpecifier(file, name) {
  if (name.startsWith("@/")) return resolve(sourceRoot, name.slice(2));
  if (name.startsWith("/")) return resolve(sourceRoot, "..", name.slice(1));
  if (name.startsWith(".")) return resolve(dirname(file), name);
  return name.startsWith("**") ? resolve(name) : null;
}

function experimentalGlob(file, argument, candidates) {
  const elements = ts.isArrayLiteralExpression(argument) ? argument.elements : [argument];
  const patterns = [];
  const excludes = [];
  for (const element of elements) {
    if (!ts.isStringLiteralLike(element)) continue;
    const negative = element.text.startsWith("!");
    const resolved = resolveSpecifier(file, negative ? element.text.slice(1) : element.text);
    if (resolved) (negative ? excludes : patterns).push(resolved);
  }
  return candidates.filter(path => patterns.some(pattern => matchesGlob(path, pattern))
    && !excludes.some(pattern => matchesGlob(path, pattern)));
}

function experimentalImports(file, text, candidates) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const imports = [];
  function visit(node) {
    const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : undefined;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const name = specifier.text;
      const target = resolveSpecifier(file, name);
      if (target === experimentalRoot || target?.startsWith(experimentalRoot + sep)) {
        imports.push(name);
      }
    }
    if (specifier && ts.isTemplateExpression(specifier)) {
      const pattern = resolveSpecifier(file, specifier.head.text
        + specifier.templateSpans.map(span => "*" + span.literal.text).join(""));
      if (pattern) imports.push(...candidates.filter(path => matchesGlob(path, pattern))
        .map(path => path.slice(sourceRoot.length + 1).split(sep).join("/")));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "glob" && ts.isMetaProperty(node.expression.expression)
        && node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.arguments[0]) {
      imports.push(...experimentalGlob(file, node.arguments[0], candidates).map(path => path.slice(sourceRoot.length + 1).split(sep).join("/")));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

it.each([
  ['import "@/experimental/oidc-auth";', "@/experimental/oidc-auth"],
  ['void import ( /* user action */ "../experimental/sandbox-init");', "../experimental/sandbox-init"],
  ['export * from "@/experimental/container-executor";', "@/experimental/container-executor"],
  ['import.meta.glob("../experimental/*.ts", { eager: true });', "experimental/sandbox-init.ts"],
  ['const load = name => import(`../experimental/${name}.ts`);', "experimental/sandbox-init.ts"],
  ['import.meta.glob(["@/**/*.ts", "!@/experimental/**"]);', null],
  ['export { default as sandbox } from "/src/experimental/sandbox-init";', "/src/experimental/sandbox-init"],
  ['// import("@/experimental/container-executor")', null],
  ['import { enabled } from "./experimental-flags";', null],
])("classifies the static module reference in %s", (source, expected) => {
  expect(experimentalImports(join(sourceRoot, "lib", "example.ts"), source, [join(experimentalRoot, "sandbox-init.ts")]))
    .toEqual(expected ? [expected] : []);
});

it("production UI has no static module references to experimental adapters", { timeout: 30_000 }, () => {
  const paths = productionSources(sourceRoot);
  const candidates = readdirSync(experimentalRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  expect(paths.length).toBeGreaterThan(0);
  const imports = paths.flatMap(file =>
    experimentalImports(file, readFileSync(file, "utf8"), candidates).map(name => `${relative(sourceRoot, file)}: ${name}`));
  expect(imports).toEqual([]);
});
