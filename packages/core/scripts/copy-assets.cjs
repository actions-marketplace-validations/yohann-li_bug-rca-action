const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
fs.cpSync(path.join(root, 'src/services/runtime'), path.join(root, 'dist/services/runtime'), { recursive: true, filter: (file) => !file.endsWith('.spec.ts') });
