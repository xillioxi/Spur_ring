// Resolve bundled copy at build time. Never translate user text at render time.
const english = require('./android-en.json');

function translate(value) {
  const key = value.trim().replace(/\s+/g, ' ');
  if (!Object.hasOwn(english, key)) return value;
  const start = value.length - value.trimStart().length;
  return value.slice(0, start) + english[key] + value.slice(value.trimEnd().length);
}

module.exports = () => ({
  name: 'spur-android-english-copy',
  visitor: {
    Program(path, state) {
      const filename = state.filename?.replace(/\\/g, '/');
      if (!filename || filename.includes('/node_modules/') ||
          !/\/(?:App\.tsx|src\/.*\.tsx?)$/.test(filename)) return;
      // These modules interpret user expressions and protocol fields in their original language.
      if (/\/src\/(?:services\/alarmIntent|intent\/model)\.ts$/.test(filename)) return;
      path.traverse({
        StringLiteral({node}) {
          node.value = node.value === 'zh-CN' ? 'en-US' : translate(node.value);
        },
        JSXText({node}) {
          node.value = translate(node.value);
        },
        TemplateElement({node}) {
          const original = node.value.cooked;
          if (original == null) return;
          const next = translate(original);
          if (next === original) return;
          node.value.cooked = next;
          node.value.raw = next.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
        },
      });
    },
  },
});
