import { createHash } from "node:crypto";
import { extname } from "node:path";
import { Parser, type Node } from "web-tree-sitter";
import type {
  CodeSymbol,
  GraphEdge,
  Language,
  SourceReference,
} from "@agile-graph/contracts";
import { DART_SYNTAX_VERSION, extractDart } from "./dart-syntax.js";
import { loadGrammar } from "./grammar.js";

export const PARSER_VERSION =
  "web-tree-sitter:0.25.10/grammars:0.1.13/extractor:4";
// Dart has its own extractor, so its cached syntax carries its own version
// and changing that version never re-parses files in other languages.
export const DART_PARSER_VERSION = `${PARSER_VERSION}/${DART_SYNTAX_VERSION}`;
export const hash = (input: string | Uint8Array) =>
  createHash("sha256").update(input).digest("hex");
const languages: Record<string, [Language, string]> = {
  ".ts": ["typescript", "typescript"],
  ".tsx": ["typescript", "tsx"],
  ".mts": ["typescript", "typescript"],
  ".cts": ["typescript", "typescript"],
  ".js": ["javascript", "javascript"],
  ".jsx": ["javascript", "javascript"],
  ".mjs": ["javascript", "javascript"],
  ".cjs": ["javascript", "javascript"],
  ".py": ["python", "python"],
  ".go": ["go", "go"],
  ".rs": ["rust", "rust"],
  ".java": ["java", "java"],
  ".cs": ["csharp", "c_sharp"],
  ".dart": ["dart", "dart"],
};
/** The language a path is parsed as, from its extension in any case. */
export const languageOf = (path: string): Language =>
  languages[extname(path).toLowerCase()]?.[0] ?? "text";
/** The version a file's cached syntax must carry to be reused. */
export const parserVersionFor = (path: string): string =>
  languageOf(path) === "dart" ? DART_PARSER_VERSION : PARSER_VERSION;
const declarations = new Set([
  "function_declaration",
  "function_definition",
  "function_item",
  "method_declaration",
  "method_definition",
  "class_declaration",
  "class_definition",
  "class_specifier",
  "interface_declaration",
  "struct_item",
  "struct_specifier",
  "enum_item",
  "enum_declaration",
  "type_alias_declaration",
  "type_spec",
  "record_declaration",
  "constructor_declaration",
  "trait_item",
]);
const calls = new Set([
  "call_expression",
  "new_expression",
  "call",
  "method_invocation",
  "invocation_expression",
  "object_creation_expression",
]);
const imports = new Set([
  "import_statement",
  "import_from_statement",
  "import_declaration",
  "use_declaration",
  "using_directive",
  "import_spec",
]);
// Syntax trees deeper than this are not walked: the recursive walk would
// overflow the call stack long before any real source nests this far.
const MAX_NESTING_DEPTH = 1000;
class NestingTooDeepError extends Error {}
export interface ParsedFile {
  parserVersion: string;
  path: string;
  hash: string;
  language: Language;
  text: string;
  symbols: CodeSymbol[];
  edges: GraphEdge[];
  errors: string[];
  parsed: boolean;
  spans: {
    symbols: Record<
      string,
      { start: number; end: number; nameStart?: number; nameEnd?: number }
    >;
    edges: Record<string, { start: number; end: number }>;
  };
}

export async function parseFile(
  path: string,
  text: string,
  snapshotId: string,
): Promise<ParsedFile> {
  const language = languages[extname(path).toLowerCase()];
  const contentHash = hash(text);
  const source = (startLine: number, endLine: number): SourceReference => ({
    path,
    startLine,
    endLine,
    contentHash,
    snapshotId,
  });
  const fileId = hash(`file:${path}`);
  const result: ParsedFile = {
    parserVersion: parserVersionFor(path),
    path,
    hash: contentHash,
    text,
    language: language?.[0] ?? "text",
    symbols: [
      {
        id: fileId,
        name: path,
        kind: "file",
        language: language?.[0] ?? "text",
        source: source(1, text.split("\n").length),
        signature: path,
      },
    ],
    edges: [],
    errors: [],
    parsed: false,
    spans: { symbols: {}, edges: {} },
  };
  if (!language) return result;
  let parser: Parser | undefined;
  try {
    const grammar = await loadGrammar(language[1]);
    parser = new Parser();
    parser.setLanguage(grammar);
    const tree = parser.parse(text);
    if (!tree) throw new Error("Parser returned no syntax tree");
    try {
      result.parsed = true;
      if (tree.rootNode.hasError)
        result.errors.push(`${path}: syntax errors; graph may be incomplete`);
      if (language[0] === "dart") {
        extractDart(tree.rootNode, result, source);
        return result;
      }
      const bindings = new Set<string>();
      const owners = new Map<string, string>();
      const functionKinds = new Set([
        "function_declaration",
        "function_definition",
        "function_item",
      ]);
      const bareCalls = new Set<string>();
      const identifiers = (node: Node, depth = 0) => {
        if (depth > MAX_NESTING_DEPTH) throw new NestingTooDeepError();
        if (
          [
            "identifier",
            "pattern_identifier",
            "shorthand_property_identifier_pattern",
          ].includes(node.type)
        )
          bindings.add(node.text);
        for (const child of node.namedChildren)
          if (child) identifiers(child, depth + 1);
      };
      const visit = (node: Node, owner: string, depth = 0) => {
        if (depth > MAX_NESTING_DEPTH) throw new NestingTooDeepError();
        // Reject a name across the whole file if any ordinary binding can shadow
        // it. This loses recall intentionally instead of guessing scope/types.
        if (/parameter|import|use_declaration|using_directive/.test(node.type))
          identifiers(node);
        if (
          [
            "variable_declarator",
            "assignment",
            "assignment_expression",
            "augmented_assignment",
            "let_declaration",
            "short_var_declaration",
            "for_in_clause",
          ].includes(node.type)
        ) {
          const binding =
            node.childForFieldName("name") ??
            node.childForFieldName("left") ??
            node.childForFieldName("pattern");
          if (binding) identifiers(binding);
        }
        let currentOwner = owner;
        let isDeclaration = declarations.has(node.type);
        const anonymousDefault =
          [
            "function_declaration",
            "function_expression",
            "arrow_function",
            "class_declaration",
            "class",
          ].includes(node.type) &&
          node.parent?.type === "export_statement" &&
          /^export\s+default\b/.test(node.parent.text);
        if (anonymousDefault) isDeclaration = true;
        if (node.type === "variable_declarator") {
          const value = node.childForFieldName("value");
          isDeclaration =
            !!value &&
            ["arrow_function", "function_expression"].includes(value.type);
        }
        if (isDeclaration) {
          const name =
            node.childForFieldName("name") ??
            node.childForFieldName("declarator");
          if (name || anonymousDefault) {
            const nameText = name?.text ?? "default";
            currentOwner = hash(
              `${path}:${node.type}:${nameText}:${node.startIndex}`,
            );
            owners.set(currentOwner, owner);
            result.spans.symbols[currentOwner] = {
              start: node.startIndex,
              end: node.endIndex,
              ...(name
                ? { nameStart: name.startIndex, nameEnd: name.endIndex }
                : {}),
            };
            result.symbols.push({
              id: currentOwner,
              name: nameText,
              kind: node.type,
              language: language[0],
              source: source(
                node.startPosition.row + 1,
                node.endPosition.row + 1,
              ),
              signature: node.text.split(/[\n{]/, 1)[0]!.trim().slice(0, 500),
            });
            result.edges.push({
              id: hash(`${owner}:${currentOwner}:contains`),
              from: owner,
              to: currentOwner,
              target: nameText,
              kind: "contains",
              evidence: "resolved",
              source: source(
                node.startPosition.row + 1,
                node.endPosition.row + 1,
              ),
            });
          }
        }
        const isImport =
          imports.has(node.type) ||
          (node.type === "export_statement" &&
            !!node.childForFieldName("source"));
        if (calls.has(node.type) || isImport) {
          const callable =
            node.childForFieldName("function") ??
            node.childForFieldName("name") ??
            node.childForFieldName("expression");
          const target = isImport
            ? node.text.slice(0, 500)
            : (
                callable?.text ??
                node.namedChildren[0]?.text ??
                node.text
              ).slice(0, 500);
          const edgeId = hash(
            `${path}:${node.startIndex}:${node.endIndex}:${node.type}`,
          );
          result.spans.edges[edgeId] = {
            start: node.startIndex,
            end: node.endIndex,
          };
          if (
            calls.has(node.type) &&
            callable?.type === "identifier" &&
            !node.childForFieldName("object") &&
            !node.childForFieldName("receiver")
          )
            bareCalls.add(edgeId);
          result.edges.push({
            id: edgeId,
            from: currentOwner,
            to: null,
            target,
            kind: isImport ? "imports" : "calls",
            evidence: "syntactic",
            source: source(
              node.startPosition.row + 1,
              node.endPosition.row + 1,
            ),
          });
        }
        for (const child of node.namedChildren)
          if (child) visit(child, currentOwner, depth + 1);
      };
      visit(tree.rootNode, fileId);
      if (!tree.rootNode.hasError)
        for (const edge of result.edges) {
          if (
            edge.kind !== "calls" ||
            !bareCalls.has(edge.id) ||
            bindings.has(edge.target)
          )
            continue;
          const candidates = result.symbols.filter(
            (symbol) =>
              symbol.name === edge.target && functionKinds.has(symbol.kind),
          );
          if (candidates.length !== 1) continue;
          const candidate = candidates[0]!;
          // Lexical ancestor visibility only; never resolve sibling nested scopes,
          // member dispatch, imported aliases, overloads, or syntax-error trees.
          const lineage = new Set([fileId]);
          let current: string | undefined = edge.from;
          while (current && !lineage.has(current)) {
            lineage.add(current);
            current = owners.get(current);
          }
          if (lineage.has(owners.get(candidate.id) ?? "")) {
            edge.to = candidate.id;
            edge.evidence = "heuristic"; // lexical candidate, NOT a runtime call-graph proof
          }
        }
    } finally {
      tree.delete();
    }
  } catch (error) {
    if (error instanceof NestingTooDeepError)
      result.errors.push(
        `${path}: nesting too deep (limit ${MAX_NESTING_DEPTH}); graph may be incomplete`,
      );
    else
      result.errors.push(
        `${path}: parser unavailable (${error instanceof Error ? error.message : String(error)})`,
      );
  } finally {
    parser?.delete();
  }
  return result;
}

// Split at declaration boundaries where possible. Chunk size is conservative
// UTF-8 bytes, not an assumed provider tokenizer. Source lines remain exact.
export function chunkFile(
  file: ParsedFile,
  snapshotId: string,
): { id: string; text: string; source: SourceReference }[] {
  const lines = file.text.split("\n");
  const boundaries = new Set(
    file.symbols
      .filter((symbol) => symbol.kind !== "file")
      .map((symbol) => symbol.source.startLine - 1),
  );
  const chunks: { id: string; text: string; source: SourceReference }[] = [];
  let start = 0,
    accumulated: string[] = [],
    bytes = 0;
  const flush = () => {
    if (!accumulated.length) return;
    const text = accumulated.join("\n");
    if (text.trim())
      chunks.push({
        id: hash(`${file.path}:${start}:${hash(text)}`),
        text,
        source: {
          path: file.path,
          startLine: start + 1,
          endLine: start + accumulated.length,
          contentHash: file.hash,
          snapshotId,
        },
      });
    accumulated = [];
    bytes = 0;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (Buffer.byteLength(line) > 2048) {
      // One line over the limit (minified code) is split by code point so no
      // chunk exceeds it; the pieces share that line's exact source range.
      flush();
      let piece = "",
        pieceBytes = 0,
        offset = 0;
      const emit = () => {
        if (piece.trim())
          chunks.push({
            id: hash(`${file.path}:${index}:${offset}:${hash(piece)}`),
            text: piece,
            source: {
              path: file.path,
              startLine: index + 1,
              endLine: index + 1,
              contentHash: file.hash,
              snapshotId,
            },
          });
        offset += piece.length;
        piece = "";
        pieceBytes = 0;
      };
      for (const char of line) {
        const size = Buffer.byteLength(char);
        if (pieceBytes + size > 2048) emit();
        piece += char;
        pieceBytes += size;
      }
      emit();
      continue;
    }
    if (
      accumulated.length &&
      (bytes + Buffer.byteLength(line) > 2048 || boundaries.has(index))
    )
      flush();
    if (!accumulated.length) start = index;
    accumulated.push(line);
    bytes += Buffer.byteLength(line) + 1;
  }
  flush();
  return chunks;
}
