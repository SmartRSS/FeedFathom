import { readFileSync } from "node:fs";
import { definePlugin, defineRule } from "@oxlint/plugins";

const schemaCompileModuleScope = defineRule({
  meta: {
    messages: {
      nested:
        "`Schema.Compile()` must be called at module scope -- inside a function it recompiles the validator on every call. Hoist it to a module-level `const`.",
    },
    type: "problem",
  },
  createOnce(context) {
    return {
      ':function CallExpression[callee.type="MemberExpression"][callee.object.type="Identifier"][callee.object.name="Schema"][callee.property.type="Identifier"][callee.property.name="Compile"]'(
        node,
      ) {
        context.report({ messageId: "nested", node });
      },
    };
  },
});

const awaitAsyncExpect = defineRule({
  meta: {
    messages: {
      floating:
        "Write `await expect(...).{{matcher}}...`. Without the `await` the test ends before the promise settles, so the assertion can never fail it.",
    },
    type: "problem",
  },
  createOnce(context) {
    return {
      'MemberExpression[property.type="Identifier"][property.name=/^(rejects|resolves)$/][object.type="CallExpression"][object.callee.type="Identifier"][object.callee.name="expect"]'(
        node,
      ) {
        let chain = node;
        while (
          (chain.parent.type === "MemberExpression" &&
            chain.parent.object === chain) ||
          (chain.parent.type === "CallExpression" &&
            chain.parent.callee === chain)
        ) {
          chain = chain.parent;
        }
        if (chain.parent.type !== "ExpressionStatement") return;
        const matcher = node.property.name;
        context.report({ data: { matcher }, messageId: "floating", node: chain });
      },
    };
  },
});

const noBarrelFile = defineRule({
  meta: {
    messages: {
      barrel:
        "This module only re-exports {{count}} binding(s) from other modules. Import from the defining module instead of adding a barrel.",
    },
    schema: [
      {
        additionalProperties: false,
        properties: { allow: { items: { type: "string" }, type: "array" } },
        type: "object",
      },
    ],
    type: "suggestion",
  },
  createOnce(context) {
    /** @type {Set<string>} */
    let importedNames = new Set();
    let reexported = 0;
    let ownExports = 0;
    let exempt = false;

    return {
      before() {
        importedNames = new Set();
        reexported = 0;
        ownExports = 0;
        const allow = context.options[0]?.allow ?? [];
        const path = context.filename.replaceAll("\\", "/");
        exempt = allow.some((suffix) => path.endsWith(suffix));
      },
      ExportAllDeclaration() {
        reexported += 1;
      },
      ExportDefaultDeclaration() {
        ownExports += 1;
      },
      ExportNamedDeclaration(node) {
        if (node.declaration) {
          ownExports += 1;
          return;
        }
        for (const { local } of node.specifiers) {
          if (
            node.source ||
            (local.type === "Identifier" && importedNames.has(local.name))
          )
            reexported += 1;
          else ownExports += 1;
        }
      },
      ImportDeclaration(node) {
        for (const specifier of node.specifiers) {
          importedNames.add(specifier.local.name);
        }
      },
      "Program:exit"(node) {
        if (exempt || ownExports > 0 || reexported === 0) return;
        context.report({
          data: { count: String(reexported) },
          messageId: "barrel",
          node,
        });
      },
    };
  },
});

/**
 * @param {string} filename
 * @returns {string}
 */
function repoRelative(filename) {
  const path = filename.replaceAll("\\", "/");
  if (path.startsWith("src/")) return path;
  const index = path.lastIndexOf("/src/");
  return index === -1 ? "" : path.slice(index + 1);
}

/**
 * @param {string} path
 * @returns {{ kind: string, name: string } | null}
 */
function layerOf(path) {
  if (!path.startsWith("src/")) return null;
  const [, group = "", name] = path.split("/");
  if (name === undefined) return { kind: "root", name: "" };
  if (group === "shared" || group === "platform") {
    return { kind: group, name: "" };
  }
  if (group === "features") return { kind: "feature", name };
  if (group === "spa" || group === "extension") {
    return { kind: "client", name: group };
  }
  return null;
}

/**
 * @type {Record<string, string>}
 */
const SUBPATH_PREFIXES = Object.fromEntries(
  Object.entries(
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ).imports,
  ).map(([alias, target]) => [
    alias.replace(/\*$/, ""),
    String(target).replace(/^\.\//, "").replace(/\*$/, ""),
  ]),
);

/**
 * @param {string} from
 * @param {string} specifier
 * @returns {string | null}
 */
function targetOf(from, specifier) {
  for (const [prefix, root] of Object.entries(SUBPATH_PREFIXES)) {
    if (specifier.startsWith(prefix)) {
      return root + specifier.slice(prefix.length);
    }
  }
  if (!specifier.startsWith(".")) return null;
  const segments = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return segments.join("/");
}

/**
 * @param {{ kind: string, name: string }} from
 * @param {{ kind: string, name: string }} to
 * @param {Record<string, string[]>} dag
 * @returns {boolean}
 */
function allows(from, to, dag) {
  if (from.kind === "root" || to.kind === "shared") return true;
  if (to.kind === from.kind && to.name === from.name) return true;
  if (from.kind !== "feature") return false;
  if (to.kind === "platform") return true;
  return to.kind === "feature" && (dag[from.name] ?? []).includes(to.name);
}

/**
 * @param {{ kind: string, name: string }} layer
 * @returns {string}
 */
function describeLayer(layer) {
  if (layer.kind === "feature") return `feature '${layer.name}'`;
  if (layer.kind === "client") return `client '${layer.name}'`;
  if (layer.kind === "root") return "the composition root";
  return `the ${layer.kind} layer`;
}

const layerBoundaries = defineRule({
  meta: {
    messages: {
      forbidden:
        "{{from}} may not import {{to}}. See CONTEXT.md for the layer direction; if this edge is legitimate, declare it in the feedfathom/layer-boundaries options.",
    },
    schema: [
      {
        additionalProperties: false,
        properties: {
          features: {
            additionalProperties: { items: { type: "string" }, type: "array" },
            type: "object",
          },
        },
        type: "object",
      },
    ],
    type: "problem",
  },
  createOnce(context) {
    let path = "";
    /** @type {{ kind: string, name: string } | null} */
    let from = null;

    /**
     * @param {{ source: { value: unknown } | null }} node
     */
    const check = (node) => {
      if (!from) return;
      const specifier = node.source?.value;
      if (typeof specifier !== "string") return;
      const target = targetOf(path, specifier);
      if (target === null) return;
      const to = layerOf(target);
      const dag = context.options[0]?.features ?? {};
      if (!to || allows(from, to, dag)) return;
      context.report({
        data: { from: describeLayer(from), to: describeLayer(to) },
        messageId: "forbidden",
        node,
      });
    };

    return {
      before() {
        path = repoRelative(context.filename);
        from = path.endsWith(".test.ts") ? null : layerOf(path);
      },
      ExportAllDeclaration: check,
      ExportNamedDeclaration: check,
      ImportDeclaration: check,
      ImportExpression: check,
    };
  },
});

const directivePatterns = [
  /^\s*(?:eslint|oxlint)-(?:disable|enable)/,
  /^\s*@ts-expect-error/,
  /^\s*[#@]__(?:PURE|NO_SIDE_EFFECTS)__\s*$/,
  /^\/\s*<reference /,
];

/**
 * @param {{ type: string, value: string }} comment
 * @returns {boolean}
 */
function isDirective(comment) {
  if (comment.type === "Shebang") return true;
  if (directivePatterns.some((pattern) => pattern.test(comment.value))) {
    return true;
  }
  if (comment.type !== "Block" || !comment.value.startsWith("*")) return false;
  const lines = comment.value
    .split("\n")
    .map((line) => line.replace(/^\s*\*+/, "").trim())
    .filter((line) => line !== "" && line !== "/");
  return (
    lines.length > 0 &&
    lines.every((line) =>
      /^@(?:type|param|returns|typedef|template)\b/.test(line),
    )
  );
}

const noComments = defineRule({
  meta: {
    messages: {
      comment:
        "Comments are banned. Delete it if the code already says it; move a decision into docs/adr/; file an issue for a workaround. See docs/adr/0023-no-comments-in-source.md.",
      overBudget:
        "This file may keep {{budget}} comment(s) from before the ban and has {{count}}. Delete the new comment instead of raising the budget.",
      staleBudget:
        "This file has {{count}} comment(s) but its budget in .oxlintrc.json is {{budget}}. Lower the budget to {{count}} so the deleted comments cannot come back.",
    },
    schema: [
      {
        additionalProperties: false,
        properties: {
          budget: {
            additionalProperties: { minimum: 0, type: "integer" },
            type: "object",
          },
        },
        type: "object",
      },
    ],
    type: "suggestion",
  },
  createOnce(context) {
    return {
      "Program:exit"(node) {
        const path = context.filename.replaceAll("\\", "/");
        const budgets = context.options[0]?.budget ?? {};
        const key = Object.keys(budgets).find((suffix) =>
          path.endsWith(suffix),
        );
        const budget = key === undefined ? 0 : budgets[key];
        const comments = context.sourceCode
          .getAllComments()
          .filter((comment) => !isDirective(comment));
        if (budget === 0) {
          for (const comment of comments) {
            context.report({ messageId: "comment", node: comment });
          }
          return;
        }
        const data = { budget: String(budget), count: String(comments.length) };
        if (comments.length > budget) {
          context.report({ data, messageId: "overBudget", node });
        } else if (comments.length < budget) {
          context.report({ data, messageId: "staleBudget", node });
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: "feedfathom" },
  rules: {
    "await-async-expect": awaitAsyncExpect,
    "layer-boundaries": layerBoundaries,
    "no-barrel-file": noBarrelFile,
    "no-comments": noComments,
    "schema-compile-module-scope": schemaCompileModuleScope,
  },
});
