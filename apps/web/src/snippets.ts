import type { Language } from './api/client';

export interface Snippet {
  id: string;
  label: string;
  stdin?: string;
  code: Record<Language, string>;
}

// Three deliberately chosen scenarios that exercise distinct backend paths:
// a clean run, a SYNTAX_ERROR categorization, and the 5s sandbox timeout.
export const SNIPPETS: Snippet[] = [
  {
    id: 'hello-world',
    label: 'Hello World',
    code: {
      cpp: '#include <iostream>\nint main() { std::cout << "Hello, World!\\n"; }',
      python: 'print("Hello, World!")',
      javascript: 'console.log("Hello, World!");',
    },
  },
  {
    id: 'add',
    label: 'Add numbers',
    stdin: '10 20',
    code: {
      cpp: '#include <iostream>\nint main() { int a, b; std::cin >> a >> b; std::cout << a + b; }',
      python: 'import sys\na, b = map(int, sys.stdin.read().split())\nprint(a + b)',
      javascript: 'const [a, b] = require("fs").readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);\nconsole.log(a + b);',
    },
  },
  {
    id: 'syntax-error',
    label: 'Syntax Error',
    code: {
      cpp: 'int main() { return }',
      python: 'def broken(:\n    pass',
      javascript: 'function broken( {\n  return 1;\n}',
    },
  },
  {
    id: 'infinite-loop',
    label: 'Infinite Loop',
    code: {
      cpp: 'int main() { for (;;) {} }',
      python: 'while True:\n    pass',
      javascript: 'while (true) {}',
    },
  },
];

export const DEFAULT_LANGUAGE: Language = 'python';
