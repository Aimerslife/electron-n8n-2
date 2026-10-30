const vm = require('node:vm')

const source = [{ id: 1 }, { id: 2 }]
const context = vm.createContext({ __INPUT__: 'null', __SOURCE__: JSON.stringify(source), console })
const code = `const rows = Array.isArray(source) ? source : []
return { rows, ok: true }`
const wrapped = `(async () => {\n"use strict";\nconst input = JSON.parse(__INPUT__);\nconst source = JSON.parse(__SOURCE__);\n${code}\n})()`

vm.runInContext(wrapped, context)
  .then((value) => console.log(JSON.stringify(value)))
  .catch((error) => console.error('failed:', error.message))
