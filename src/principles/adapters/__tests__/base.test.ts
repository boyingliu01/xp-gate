import { describe, it, expect, vi, type Mock } from 'vitest';;
import type { Adapter } from '../../types';
import { BaseAdapter } from '../base';

class MockAdapter extends BaseAdapter {
  parseAST(): unknown {
    return { content: this.fileContent, astType: 'mock' };
  }
  extractFunctions(): unknown[] {
    return [];
  }
  extractClasses(): unknown[] {
    return [];
  }
  /** Typed expose of the protected scanner, so tests need no `as any`. */
  runExtractCodeBlock(startPos: number, maxFallback?: number): string {
    return this.extractCodeBlock(startPos, maxFallback);
  }
}

vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
}));

import { readFileSync } from 'fs';

describe('BaseAdapter - Default Implementation', () => {

  it('should implement the Adapter interface', () => {
    (readFileSync as Mock).mockReturnValue('mock file content\ntest line 2');
    const adapter = new MockAdapter('./test.ts');
    const implemented: Adapter = adapter as unknown as Adapter;
    
    expect(implemented).toBeDefined();
    expect(implemented.detectLanguage).toBeDefined();
    expect(implemented.parseAST).toBeDefined();
    expect(implemented.extractFunctions).toBeDefined();
    expect(implemented.extractClasses).toBeDefined();
    expect(implemented.countLines).toBeDefined();
  });

  it('should detect language based on file extension', () => {
    (readFileSync as Mock).mockReturnValue('file content');
    
    const adapterTs = new MockAdapter('./test.ts');
    expect(adapterTs.detectLanguage()).toBe('typescript');
    
    const adapterTsx = new MockAdapter('./test.tsx');
    expect(adapterTsx.detectLanguage()).toBe('typescript');  
    
    const adapterJs = new MockAdapter('./test.js');
    expect(adapterJs.detectLanguage()).toBe('javascript');
    
    const adapterPy = new MockAdapter('./test.py');
    expect(adapterPy.detectLanguage()).toBe('python');
    
    const adapterUnknown = new MockAdapter('./test.unknown');
    expect(adapterUnknown.detectLanguage()).toBe('unknown');
  });

  it('should parse file AST correctly', () => {
    (readFileSync as Mock).mockReturnValue('mock file content\ntest line 2');
    const adapter = new MockAdapter('./test.ts');
    const ast = adapter.parseAST();
    expect(ast).toEqual({ content: 'mock file content\ntest line 2', astType: 'mock' });
  });

  it('should extract functions from AST', () => {
    (readFileSync as Mock).mockReturnValue('');
    const adapter = new MockAdapter('./test.ts');
    const functions = adapter.extractFunctions();
    expect(Array.isArray(functions)).toBe(true);
  });

  it('should extract classes from AST', () => {
    (readFileSync as Mock).mockReturnValue('');
    const adapter = new MockAdapter('./test.ts');
    const classes = adapter.extractClasses();
    expect(Array.isArray(classes)).toBe(true);
  });

  it('should count physical lines correctly', () => {
    (readFileSync as Mock).mockReturnValue('line 1\nline 2\nline 3');
    const adapter = new MockAdapter('./test.ts');
    const lineCount = adapter.countLines();
    expect(lineCount).toBe(3);
  });

  it('should throw error for unsupported file operations', () => {
    (readFileSync as Mock).mockImplementation(() => {
      throw new Error('Could not read file');
    });
    
    expect(() => {
      new MockAdapter('./nonexistent-file.txt');
    }).toThrow('Could not read file:');
  });
});
describe('BaseAdapter advanceBraceTracker via extractCodeBlock', () => {
  it('returns the balanced block, including nested braces', () => {
    (readFileSync as Mock).mockReturnValue('foo { a { b } c } tail');
    const adapter = new MockAdapter('./test.ts');
    const block = adapter.runExtractCodeBlock('foo '.length);
    expect(block).toBe('{ a { b } c }');
  });

  it('falls back when the block is never closed', () => {
    (readFileSync as Mock).mockReturnValue('foo { a { b }');
    const adapter = new MockAdapter('./test.ts');
    const block = adapter.runExtractCodeBlock('foo '.length);
    // Unclosed block: the scanner never closes, so the fallback slice wins.
    expect(block).toBe('{ a { b }');
  });

  it('truncates the fallback slice at maxFallback', () => {
    (readFileSync as Mock).mockReturnValue('foo { a { b }');
    const adapter = new MockAdapter('./test.ts');
    const block = adapter.runExtractCodeBlock('foo '.length, 4);
    expect(block).toBe('{ a ');
  });
});
