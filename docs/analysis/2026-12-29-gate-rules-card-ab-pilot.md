# gate-rules --card A/B 试点（2026-12-29）

> 后续 20 任务 × 2 臂的大规模验证见 [2026-12-29-gate-rules-card-ab-large.md](2026-12-29-gate-rules-card-ab-large.md)。

状态：**小样本试点，不是统计显著结论**。

## 问题

把门禁规则作为构建提示词前置给生成代理，能否减少生成代码的静态门禁违规
（尤其是 CCN > 10）？

## 方法

- 在独立目录 `/tmp/ab-card` 运行 6 个同模型编码子代理：3 个 TypeScript 任务 × 2 组。
- control 组：只给任务描述；treatment 组：先读取 `xp-gate gate-rules --card`
  在最小 TS 项目（`.principlesrc` + `package.json` + `tests/` + `vitest.config.ts`）
  生成的卡，并要求遵守。
- 任务：`parseConfig`（JSON 与 key=value 解析校验）、`calculateInvoice`
  （折扣/税费/优惠券）、`withRetry`（指数退避重试）。
- 独立判分（判分脚本见本文附录；原始输出在临时目录）：
  1. `xp-gate principles <file>` 的 error / warning 数量；
  2. `lizard --csv <file>` 中 CCN > 10 的函数数量；
  3. Gate 5a 测试配对（同目录 `.test`/`.spec`、`__tests__/`、`tests/`、`test/`
     或 `@no-test-required: <≥10字理由>` / `@no-test`）。

## 结果

| 组 | 生产文件 | 测试文件 | principles error | principles warning | CCN>10 函数 | 未配对文件 |
|---|---:|---:|---:|---:|---:|---:|
| control | 3 | 3 | 0 | 0 | 2 | 0 |
| treatment | 3 | 3 | 0 | 0 | 0 | 0 |

CCN > 10 明细：

- control/t1 `parseKeyValueConfig` CCN=11
- control/t3 `resolveOptions` CCN=11
- treatment 三任务无 >10 函数

## 解读与限制

- 方向性支持：本试点中 treatment 把 CCN>10 违规从 2 降到 0；两组的 principles
  error/warning 都为 0，且两组代理都自行创建了配套测试，因此本试点未区分出
  Gate 5a 配对规则的效果。
- 样本量小（每臂 3 个任务）、只用单一模型、任务为合成任务、只做静态判分；
  不能据此声称整体首轮通过率、返工率或耗时/token 有统计显著改善。
- 需要更大规模的 A/B（更多任务、不同模型、真实仓库；并记录首轮门禁通过率、
  返工轮次与 token/时间成本）才能做产品级结论。本次结果只作为后续验证的
  起点与基线。

## 附录：独立判分脚本（当时运行版本，路径为当时的临时目录）

```python
import os, subprocess, glob, re, json
ROOT='/tmp/ab-card'
XC='/home/bull/xp-gate/.agents/worktrees/gate-rules-full/src/npm-package/bin/xp-gate.js'
PROJECT='/tmp/ab-project'

def prod_files(task_dir):
    out=[]
    for dp,_,fs in os.walk(task_dir):
        for f in fs:
            if not f.endswith(('.ts','.tsx')): continue
            if re.search(r'\.(test|spec)\.', f) or '__tests__' in dp: continue
            out.append(os.path.join(dp,f))
    return sorted(out)

def test_files(task_dir):
    out=[]
    for dp,_,fs in os.walk(task_dir):
        for f in fs:
            if f.endswith(('.ts','.tsx')) and (re.search(r'\.(test|spec)\.',f) or '__tests__' in dp or dp.endswith('/tests') or dp.endswith('/test')):
                out.append(os.path.join(dp,f))
    return out

def has_matching_test(src, task_dir):
    base,ext=os.path.splitext(src)
    d,f=os.path.split(src); name=os.path.splitext(f)[0]
    cands=[base+'.test'+ext, base+'.spec'+ext,
           os.path.join(d,'__tests__',name+'.test'+ext), os.path.join(d,'__tests__',name+'.spec'+ext),
           os.path.join(task_dir,'tests',name+'.test'+ext), os.path.join(task_dir,'tests',name+'.spec'+ext),
           os.path.join(task_dir,'test',name+'.test'+ext), os.path.join(task_dir,'test',name+'.spec'+ext)]
    if any(os.path.exists(c) for c in cands): return True
    # ancestor __tests__ with issue-NNN- prefix
    cur=d
    while True:
        td=os.path.join(cur,'__tests__')
        if os.path.isdir(td):
            for f in os.listdir(td):
                if re.match(r'issue-[^/]+-'+re.escape(name)+r'\.(test|spec)\.ts$', f): return True
        parent=os.path.dirname(cur)
        if parent==cur: break
        cur=parent
    try:
        txt=open(src,encoding='utf-8').read()
        if re.search(r'@no-test-required\s*:\s*.{10,}', txt) or '@no-test' in txt: return True
    except Exception: pass
    return False

def principles_violations(file):
    p=subprocess.run(['node',XC,'principles',file],cwd=PROJECT,capture_output=True,text=True,timeout=120)
    txt=p.stdout+p.stderr
    errs=len(re.findall(r'\[ERROR\]',txt)); warns=len(re.findall(r'\[WARNING\]',txt))
    rules=re.findall(r'\[(?:ERROR|WARNING)\]\s+([a-z0-9.\-]+)',txt)
    return errs,warns,rules

def ccn_over(file, limit=10):
    p=subprocess.run(['lizard','--csv',file],capture_output=True,text=True,timeout=120)
    n=0
    for line in p.stdout.splitlines():
        parts=line.split(',')
        if len(parts)>2 and parts[1].isdigit():
            try:
                if int(parts[1])>limit: n+=1
            except: pass
    return n

rows={}
for arm in ['control','treatment']:
    for task in ['t1','t2','t3']:
        d=os.path.join(ROOT,arm,task)
        prods=prod_files(d); tests=test_files(d)
        e=w=ccn=unpaired=0; rules=[]; details=[]
        for f in prods:
            we,ww,rr=principles_violations(f); e+=we; w+=ww; rules+=rr
            ccn+=ccn_over(f)
            ok=has_matching_test(f,d)
            if not ok: unpaired+=1
            details.append({'file':os.path.relpath(f,d),'errors':we,'warnings':ww,'rules':rr,'ccnOver10':ccn_over(f),'paired':ok})
        rows[f'{arm}/{task}']={'prodFiles':len(prods),'testFiles':len(tests),'principlesErrors':e,'principlesWarnings':w,'rules':rules,'ccnOver10':ccn,'unpaired':unpaired,'details':details}
for k,v in rows.items():
    print(k, {kk:v[kk] for kk in ['prodFiles','testFiles','principlesErrors','principlesWarnings','ccnOver10','unpaired']}, sorted(set(v['rules']))[:6])
for arm in ['control','treatment']:
    tot={kk:sum(rows[f'{arm}/{t}'][kk] for t in ['t1','t2','t3']) for kk in ['prodFiles','testFiles','principlesErrors','principlesWarnings','ccnOver10','unpaired']}
    print('TOTAL',arm,tot)
json.dump(rows,open('/tmp/ab-card/result.json','w'),indent=2)

```
