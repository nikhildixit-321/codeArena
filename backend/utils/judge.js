const axios = require('axios');

const JUDGE0_API_URL = 'https://ce.judge0.com';

// Map to Judge0 Language IDs
const LANGUAGE_IDS = {
  javascript: 63,
  python: 71,
  cpp: 54,
  java: 62
};

const wrapCode = (code, language, input = null, functionName = 'solution') => {
  let sourceCode = code;

  if (language === 'javascript') {
    let targetFunction = functionName || 'solution';
    // Dynamically extract function name for JS
    const jsMatch = code.match(/var\s+(\w+)\s*=\s*function/);
    const jsMatch2 = code.match(/function\s+(\w+)\s*\(/);
    if (jsMatch) targetFunction = jsMatch[1];
    else if (jsMatch2) targetFunction = jsMatch2[1];

    if (input !== null) {
      if (code.includes('class Solution')) {
        sourceCode += `\nconst sol = new Solution();\nconsole.log(JSON.stringify(sol.${targetFunction}(${input})));`;
      } else {
        sourceCode += `\nconsole.log(JSON.stringify(${targetFunction}(${input})));`;
      }
    }
  } else if (language === 'python') {
    if (input !== null) {
      if (code.includes('class Solution')) {
        sourceCode += `\nimport json\nsol = Solution()\nprint(sol.${functionName}(${input}))`;
      } else {
        sourceCode += `\nimport json\nprint(${functionName}(${input}))`;
      }
    }
  } else if (language === 'cpp') {
    if (!code.includes('main(') && !code.includes('main (')) {
      const isClass = code.includes('class Solution');
      let targetFunction = functionName || 'solution';
      
      // Dynamically extract function name from user's C++ code to prevent mismatch
      if (isClass) {
        const match = code.match(/public:\s*[\w<>\s\*&:]+\s+(\w+)\s*\(/);
        if (match) targetFunction = match[1];
      }

      // Robust argument splitting for C++ (handling nested brackets)
      let argDecls = '';
      let callArgs = '';
      if (input !== null) {
        const args = [];
        let current = '';
        let depth = 0;
        for (let i = 0; i < input.length; i++) {
          const char = input[i];
          if (char === '[' || char === '{') depth++;
          if (char === ']' || char === '}') depth--;
          if (char === ',' && depth === 0) {
            args.push(current.trim());
            current = '';
          } else {
            current += char;
          }
        }
        args.push(current.trim());

        const transformedArgs = args.map((arg, i) => {
          const val = arg.replace(/\[/g, '{').replace(/\]/g, '}');
          const varName = `__arg${i}`;
          if (val.startsWith('{')) {
            // Manual type detection for containers since CTAD might not be supported
            if (val.includes('{{') || val.match(/\{\s*\{/)) {
              argDecls += `    vector<vector<int>> ${varName} = ${val};\n`;
            } else {
              argDecls += `    vector<int> ${varName} = ${val};\n`;
            }
          } else if (val.startsWith('"') || val.startsWith("'")) {
            argDecls += `    string ${varName} = ${val};\n`;
          } else {
            argDecls += `    auto ${varName} = ${val};\n`;
          }
          return varName;
        });
        callArgs = transformedArgs.join(', ');
      }

      sourceCode = `#include <iostream>
#include <vector>
#include <string>
#include <algorithm>
#include <unordered_map>
#include <map>
#include <set>
#include <queue>
#include <stack>
#include <math.h>

using namespace std;

${code}

// Helper to print results
template<typename T>
void printRes(const T& t) { cout << t << endl; }

template<typename T>
void printRes(const vector<T>& v) {
    cout << "[";
    for(size_t i = 0; i < v.size(); ++i) {
        cout << v[i] << (i == v.size() - 1 ? "" : ",");
    }
    cout << "]" << endl;
}

int main() {
    ${isClass ? 'Solution sol;' : ''}
    try {
${argDecls}
        auto result = ${isClass ? 'sol.' : ''}${targetFunction}(${callArgs});
        printRes(result);
    } catch (...) {
        return 1;
    }
    return 0;
}
`;
    }
  } else if (language === 'java') {
    if (!code.includes('public static void main')) {
      sourceCode = `import java.util.*;
import java.util.stream.*;

public class Main {
    ${code}
    
    public static void main(String[] args) {
        Solution sol = new Solution();
        // For simplicity in Java, we expect a standard method call pattern
        // This is a basic wrapper, ideally it should match the question signature
        System.out.println(sol.${functionName || 'solution'}(/* inputs here */));
    }
}
`;
    }
  }
  return sourceCode;
};

const executeCode = async (code, testCases, language, functionName = 'solution') => {
  const languageId = LANGUAGE_IDS[language] || 63;
  const results = [];

  for (const tc of testCases) {
    const sourceCode = wrapCode(code, language, tc.input, functionName);
    const encodedCode = Buffer.from(sourceCode, 'utf8').toString('base64');

    try {
      const response = await axios.post(
        `${JUDGE0_API_URL}/submissions?wait=true&base64_encoded=true`,
        {
          source_code: encodedCode,
          language_id: languageId,
          stdin: Buffer.from("", 'utf8').toString('base64')
        }
      );

      const result = response.data;
      const stdout = result.stdout ? Buffer.from(result.stdout, 'base64').toString('utf8').trim() : '';
      const stderr = result.stderr ? Buffer.from(result.stderr, 'base64').toString('utf8').trim() : '';
      const compile_output = result.compile_output ? Buffer.from(result.compile_output, 'base64').toString('utf8').trim() : '';

      const cleanStdout = stdout.replace(/\s/g, '');
      const cleanExpected = (tc.output || '').replace(/\s/g, '');
      const passed = cleanStdout === cleanExpected || stdout === tc.output;

      results.push({
        passed,
        input: tc.input,
        actual: stdout || stderr || compile_output,
        expected: tc.output,
        executionTime: parseFloat(result.time || 0) * 1000
      });

    } catch (err) {
      console.error("Judge0 Error:", err.message);
      results.push({
        passed: false,
        actual: "Execution Error",
        expected: tc.output,
        executionTime: 0
      });
    }
  }

  const allPassed = results.every(r => r.passed);
  const totalTime = results.reduce((acc, r) => acc + r.executionTime, 0);
  const avgTime = results.length > 0 ? (totalTime / results.length).toFixed(2) : 0;

  return {
    allPassed,
    avgTime,
    results
  };
};

module.exports = { executeCode, wrapCode };
