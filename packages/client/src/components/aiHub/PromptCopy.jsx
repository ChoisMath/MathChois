import { Link } from 'react-router-dom';
import { finalPrompt } from '@mathchois/shared';
import { detailCopyState } from '../../lib/aiHub/copyState';
import { COPY_FAILED, useCopyFeedback } from '../../hooks/useCopyFeedback';
import './aiHubMotion.css';

const LABEL = { en: '프롬프트 복사 (영문)', ko: '프롬프트 복사 (국문)' };

/**
 * 프롬프트 복사 단추 둘 + 빈칸 편집 링크(허브에 들어온 누구나 — access.canEdit).
 * 기본 상태(방식 b·로고 파일 없음·길이 10·16:9·ko…)로 완성한 글만 복사한다(장면표·소리 큐 표는 편집 화면에서 켜야 붙는다).
 * 오빠두 원본의 v2 틀은 방식 a(예시 그대로) + 그 편의 길이로 완성한다(detailCopyState).
 * item: 목록 항목 { id, source, secs, prompt: { en, ko, shots, cues, v2 } | null }
 */
export default function PromptCopy({ item, canEdit }) {
  const { id, prompt } = item;
  const { copied, failed, copy } = useCopyFeedback();

  const onCopy = (lang) => {
    if (!prompt) return;
    copy(finalPrompt({ tpl: prompt[lang], st: detailCopyState(item) ?? undefined, lang, withTables: false }), lang);
  };

  return (
    <div className="ai-actions">
      {['en', 'ko'].map((lang) => (
        <button
          key={lang}
          type="button"
          data-testid={`copy-prompt-${lang}`}
          className={`ai-pill${copied === lang ? ' is-done' : ''}`}
          disabled={!prompt}
          onClick={() => onCopy(lang)}
        >
          {copied === lang ? '복사됨' : LABEL[lang]}
        </button>
      ))}
      {canEdit ? (
        <Link to={`/ai/motion/${id}/edit`} className="ai-pill ai-pill--ghost">빈칸 편집·장면표</Link>
      ) : null}
      {!prompt ? <span className="ai-note">프롬프트 데이터 준비 중</span> : null}
      {failed ? <span role="status" data-testid="copy-failed" className="ai-note ai-note--warn">{COPY_FAILED}</span> : null}
    </div>
  );
}
