import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoagentError } from '../../src/shared/errors.js';
import {
  RESULT_STATUSES,
  isSuccessResultStatus,
  parseResultDocument,
  renderResultTemplate,
} from '../../src/kernel/tasks/result-document.js';

/**
 * result.md 的结构化状态（SPEC §8.3）。
 *
 * 这是内核在 submit_task 时的校验依据：状态是从 Worker 写的磁盘文件里读出来的，
 * 不是 Worker 在工具参数里另报一份——两份必然漂移，而"内容落盘"这条约定
 * 的全部价值就在于文件是唯一真相。
 */
describe('result.md 结构化状态 (SPEC §8.3)', () => {
  it('五个状态齐全，只有前两个算成功', () => {
    assert.deepEqual(
      [...RESULT_STATUSES],
      ['SUCCESS', 'SUCCESS_WITH_NOTES', 'REVISION_NEEDED', 'BLOCKED', 'INTERRUPTED'],
    );
    assert.equal(isSuccessResultStatus('SUCCESS'), true);
    assert.equal(isSuccessResultStatus('SUCCESS_WITH_NOTES'), true);
    assert.equal(isSuccessResultStatus('REVISION_NEEDED'), false);
    assert.equal(isSuccessResultStatus('BLOCKED'), false);
    assert.equal(isSuccessResultStatus('INTERRUPTED'), false);
  });

  it('读出状态与摘要', () => {
    const parsed = parseResultDocument(
      ['# 结果', '', '状态：SUCCESS', '', '## 摘要', '', '报告已写完，共 3 节。', ''].join('\n'),
    );
    assert.equal(parsed.status, 'SUCCESS');
    assert.equal(parsed.summary, '报告已写完，共 3 节。');
  });

  it('容忍加粗、英文标签、半角冒号与小写值', () => {
    for (const line of ['**状态**: success_with_notes', '- Status：SUCCESS_WITH_NOTES', 'STATUS:  success_with_notes  ']) {
      assert.equal(parseResultDocument(`# 结果\n\n${line}\n\n正文`).status, 'SUCCESS_WITH_NOTES', line);
    }
  });

  it('没有摘要小节时退回状态行之后的第一段正文', () => {
    const parsed = parseResultDocument('状态：BLOCKED\n\n缺少上游接口文档，无法继续。');
    assert.equal(parsed.status, 'BLOCKED');
    assert.equal(parsed.summary, '缺少上游接口文档，无法继续。');
  });

  it('缺状态行时报错，并把正确写法写进错误信息', () => {
    assert.throws(
      () => parseResultDocument('# 结果\n\n干完了。'),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /状态：SUCCESS/);
        assert.deepEqual(error.details?.allowedStatuses, [...RESULT_STATUSES]);
        return true;
      },
    );
  });

  it('状态值不在全集里时报错并列出全集', () => {
    assert.throws(
      () => parseResultDocument('状态：DONE'),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'invalid_request');
        assert.equal(error.details?.found, 'DONE');
        return true;
      },
    );
  });

  it('内核生成的 result.md 模板本身解析不通过——占位符必须被 Worker 替换掉', () => {
    assert.throws(() => parseResultDocument(renderResultTemplate()), CoagentError);
  });
});
