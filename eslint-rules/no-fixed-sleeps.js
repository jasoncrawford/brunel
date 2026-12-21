// Fixed sleeps make tests flaky: the work they wait for usually finishes in
// time, until a slow CI run (e.g. under coverage) proves otherwise. Wait for a
// positive sign that the work is done instead (see docs/testing.md).
//
// Flags a promise settled by a timer — `new Promise((r) => setTimeout(r, 10))`,
// or a timer callback that calls the resolver, including inside `Promise.race`
// — and any use of `timers/promises`. A timer that only rejects (a deadline
// that fails the test) is not a sleep.

const TIMERS_PROMISES = new Set(["timers/promises", "node:timers/promises"]);

/** True for `setTimeout(...)` and `globalThis.setTimeout(...)`. */
function isSetTimeoutCall(node) {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee.type === "Identifier") return callee.name === "setTimeout";
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.name === "setTimeout" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "globalThis"
  );
}

function isFunction(node) {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

/** @type {import("eslint").Rule.RuleModule} */
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow fixed sleeps in tests; wait for a real signal instead" },
    schema: [],
    messages: {
      sleep:
        "Don't sleep to wait for work: await a real signal (vi.waitFor or a helper in tests/helpers/). See docs/testing.md.",
      timersPromises:
        "Don't use timers/promises in tests: await a real signal (vi.waitFor or a helper in tests/helpers/). See docs/testing.md.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    function checkImportSource(source) {
      if (source?.type === "Literal" && TIMERS_PROMISES.has(source.value)) {
        context.report({ node: source, messageId: "timersPromises" });
      }
    }

    return {
      ImportDeclaration(node) {
        checkImportSource(node.source);
      },
      ImportExpression(node) {
        checkImportSource(node.source);
      },
      NewExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "Promise") return;
        const executor = node.arguments[0];
        if (!isFunction(executor) || executor.params[0]?.type !== "Identifier") return;

        const resolver = sourceCode
          .getDeclaredVariables(executor)
          .find((v) => v.defs.some((d) => d.name === executor.params[0]));
        if (!resolver) return;

        // Report each timer whose callback is, or calls, the resolver.
        const timers = new Set();
        for (const ref of resolver.references) {
          let child = ref.identifier;
          for (let parent = child.parent; parent && parent !== executor; child = parent, parent = parent.parent) {
            if (isSetTimeoutCall(parent) && parent.arguments[0] === child) {
              timers.add(parent);
              break;
            }
          }
        }
        for (const timer of timers) context.report({ node: timer, messageId: "sleep" });
      },
    };
  },
};
