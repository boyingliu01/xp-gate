/**
 * @test REQ-FN-BODY-BRACE
 * @intent 定位函数体时，返回类型注解与函数体是**同一个花括号**：
 *
 *             function f(a: string): { x: number } { ... }
 *                                    ^ 注解           ^ 函数体
 *
 *         任何「`)` 之后第一个深度 0 的 `{`」的写法都会选中注解，于是被测量的
 *         「函数体」其实是一个类型。这个缺陷在本仓被发现过四次——#754（TS 返回
 *         注解）、#861（C# 从声明起点）、#873（PHP 到文件末尾）、#890（TS 体内
 *         对象字面量）。
 *
 *         所以答案放在一个模块里，而不是散落在各适配器：下一个适配器应当继承
 *         这个结论，而不是重新发现同一个歧义。
 *
 *         判据来自**向后看**：注解是一个平衡组，其后跟着真正的函数体（或 `=>`）；
 *         函数体则跟着声明的结尾。不需要类型检查器就能区分。
 *
 * @covers AC-FNB-01 注解之后的真函数体被选中
 * @covers AC-FNB-02 普通函数体不被误判为注解（反空转）
 * @covers AC-FNB-03 表达式体箭头（`(): T => x`）不产生「函数体」
 * @covers AC-FNB-04 未闭合的组返回 -1，而不是猜一个位置
 */
import { describe, it, expect } from 'vitest';
import { matchingBrace, bodyBraceAfterTypeAnnotation } from '../function-body';

describe('matchingBrace', () => {
  it('AC-FNB-04: closes at the matching brace, or -1 when unbalanced', () => {
    expect(matchingBrace('{a{b}c}', 0)).toBe(6);
    expect(matchingBrace('{a{b}c}', 2)).toBe(4);
    // An unbalanced group must answer "unknown" rather than the end of input:
    // a guessed position would silently measure the rest of the file.
    expect(matchingBrace('{a{b}', 0)).toBe(-1);
  });
});

describe('bodyBraceAfterTypeAnnotation', () => {
  it('AC-FNB-01: returns the body brace that follows an object-literal annotation', () => {
    //             0         1         2
    //             0123456789012345678901234567
    const src = '{ x: number } { return 1; }';
    const body = bodyBraceAfterTypeAnnotation(src, 0);
    expect(body).not.toBe(-1);
    expect(src[body as number]).toBe('{');
    // The body must be the SECOND group, not the annotation itself.
    expect(src.slice(body as number)).toBe('{ return 1; }');
  });

  it('AC-FNB-01: tolerates whitespace and newlines between annotation and body', () => {
    const src = '{ x: number }\n  { return 1; }';
    const body = bodyBraceAfterTypeAnnotation(src, 0);
    expect(src.slice(body as number)).toBe('{ return 1; }');
  });

  it('AC-FNB-03: an expression-bodied arrow yields no body', () => {
    // `(): { x: number } => 1` -- there is no block. Reading the annotation as one
    // would make a concise arrow look like a measured function of length 1.
    const src = '{ x: number } => 1';
    expect(bodyBraceAfterTypeAnnotation(src, 0)).toBe(-1);
  });

  it('AC-FNB-02 anti-vacuity: a plain body is not treated as an annotation', () => {
    // `{ return 1; }` followed by `;` -- the group is the body itself.
    expect(bodyBraceAfterTypeAnnotation('{ return 1; };', 0)).toBe(-1);
    // Two adjacent statements: the group closes and NOTHING opens next.
    expect(bodyBraceAfterTypeAnnotation('{ a; } b();', 0)).toBe(-1);
  });

  it('AC-FNB-04: an unbalanced annotation answers -1', () => {
    expect(bodyBraceAfterTypeAnnotation('{ x: number {', 0)).toBe(-1);
  });
});
