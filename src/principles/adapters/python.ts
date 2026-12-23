import { BaseAdapter } from './base';
import { Adapter } from '../types';

export class PythonAdapter extends BaseAdapter implements Adapter {
  /**
   * This adapter implements rule reads of its own (exports, classes,
   * duplication), so its files are genuinely examined. Leaving the BaseAdapter
   * default (`false`) made every .py count as unanalysed: on a Python-only clean
   * repo nothingWasAnalysed() then returned exit 2 even with zero violations
   * (#993). Same declaration java/typescript/csharp already carry.
   */
  readonly declaresRuleCoverage: boolean = true;

  detectLanguage(): string {
    const ext = this.filePath.toLowerCase();
    if (ext.endsWith('.py')) {
      return 'python';
    }
    return super.detectLanguage();
  }

  parseAST(): unknown {
    return {
      content: this.fileContent,
      language: 'python',
      filePath: this.filePath
    };
  }

  extractFunctions(): unknown[] {
    const functionMatches = [];
    const fnRegex = /(async\s+)?def\s+(\w+)\s*\(([^)]*)\)\s*:/g;
    let match;

    while ((match = fnRegex.exec(this.fileContent)) !== null) {
      const code = this.getCodeBlock(match.index);
      const line = this.getLineNumber(match.index);
      const [, , , paramList] = match;
      functionMatches.push({
        name: match[2],
        type: match[1] ? 'async_function' : 'function',
        line,
        startLine: line,
        length: code.split('\n').length,
        params: paramList ? paramList.split(',').filter(p => p.trim()).length : 0,
        code
      });
    }

    return functionMatches;
  }

  extractClasses(): unknown[] {
    const classMatches = [];
    const classRegex = /class\s+(\w+)(\s*\([^)]*\))?\s*:/g;
    let match;

    while ((match = classRegex.exec(this.fileContent)) !== null) {
      const code = this.getCodeBlock(match.index);
      const line = this.getLineNumber(match.index);
      // Count methods in class body
      const methodRegex = /(?:async\s+)?def\s+\w+/g;
      const methods = code.match(methodRegex) || [];
      classMatches.push({
        name: match[1],
        type: 'class',
        line,
        startLine: line,
        length: code.split('\n').length,
        methodCount: methods.length,
        code
      });
    }

    return classMatches;
  }

  extractExports(): unknown[] {
    // Python: module-level functions and classes are considered "exports"
    const exports: unknown[] = [];
    const topLevelDefRegex = /^(?:async\s+)?def\s+(\w+)/gm;
    const topLevelClassRegex = /^class\s+(\w+)/gm;
    let match;

    while ((match = topLevelDefRegex.exec(this.fileContent)) !== null) {
      if (!match[1].startsWith('_')) {
        exports.push({ name: match[1], type: 'function', line: this.getLineNumber(match.index) });
      }
    }
    while ((match = topLevelClassRegex.exec(this.fileContent)) !== null) {
      if (!match[1].startsWith('_')) {
        exports.push({ name: match[1], type: 'class', line: this.getLineNumber(match.index) });
      }
    }
    return exports;
  }

  private getCodeBlock(startPos: number): string {
    const lines = this.fileContent.split('\n');
    const startLine = this.getLineNumber(startPos) - 1;

    const codeLines = [];
    let indentLevel = -1;

    for (let i = startLine; i < lines.length; i++) {
      if (i === startLine) { indentLevel = lines[i].search(/\S/); codeLines.push(lines[i]); continue; }
      if (!continuesBlock(lines[i], indentLevel)) break;
      codeLines.push(lines[i]);
      if (codeLines.length > MAX_BLOCK_LINES) break;
    }

    return codeLines.join('\n');
  }
}

/** How many lines a block may span before the scan gives up. */
const MAX_BLOCK_LINES = 200;

/**
 * Whether this line is still inside the block.
 *
 * A blank line always belongs to the block it sits in -- otherwise a blank line between
 * two methods would end the first one early, which is the single most common way a
 * block-extent scan goes wrong in Python.
 */
function continuesBlock(line: string, indentLevel: number): boolean {
  return isBlank(line) || line.search(/\S/) > indentLevel;
}

/** Whether this line carries no code at all. */
function isBlank(line: string): boolean {
  return line.trim() === '';
}
