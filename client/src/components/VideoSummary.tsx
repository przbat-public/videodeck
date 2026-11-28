import type { JSX } from 'react';
import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useVideoSummary } from '../hooks/useVideoSummary';
import { Button } from './ui/Button';
import { ErrorMessage } from './ui/ErrorMessage';

interface VideoSummaryProps {
  baseName: string | undefined;
  subtitlePath: string | undefined;
}

/**
 * Whether a request left focus with no home: on the page body, or still in
 * the section, where a browser that keeps focus on a disabled button leaves it
 */
function focusWasDropped(section: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || (section?.contains(active) ?? false);
}

/**
 * The AI summary of a video page. Opening the page only reads: a stored
 * summary shows at once, and without one the section offers the button that
 * makes it, when the server has a provider to ask.
 *
 * The status region is mounted with the section, empty until the button's
 * request runs: a live region created together with its text is not
 * announced, so the generating text has to appear inside one already there.
 * It stays outside the busy part, the summary, error and button the request
 * replaces: a screen reader may hold back every change inside a busy element
 * until it clears, and the region's text would come and go unread.
 */
export default function VideoSummary({ baseName, subtitlePath }: VideoSummaryProps): JSX.Element | null {
  const { t } = useTranslation();
  const headingId = useId();
  const { state, generate } = useVideoSummary(baseName, subtitlePath);
  const offerGenerate = state.summary === null && state.canGenerate;
  const sectionRef = useRef<HTMLElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const generateRef = useRef<HTMLButtonElement>(null);
  const wasGeneratingRef = useRef(false);

  // The request disables the button, and focus falls to the page body. Its
  // answer gives focus a home: the summary it made, read out as it gets
  // focus, or the button again for a retry. A read on mount moves nothing,
  // and neither does an answer that finds focus where the user has since put
  // it; the page does not scroll back to the section either.
  useEffect(() => {
    if (wasGeneratingRef.current && !state.generating && focusWasDropped(sectionRef.current)) {
      (state.summary === null ? generateRef.current : summaryRef.current)?.focus({ preventScroll: true });
    }
    wasGeneratingRef.current = state.generating;
  }, [state.generating, state.summary]);

  // Nothing to show yet (the read is in flight) or ever (no subtitles, no provider)
  if (!subtitlePath || (state.summary === null && !offerGenerate && state.error === null)) {
    return null;
  }

  return (
    <section ref={sectionRef} className="video-summary-section" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('video.summaryTitle')}</h2>
      <div aria-busy={state.generating}>
        {state.summary !== null && (
          <div ref={summaryRef} className="summary-content" tabIndex={-1}>
            <p>{state.summary}</p>
            {state.truncated && <p className="summary-truncated-notice">{t('video.summaryTruncated')}</p>}
          </div>
        )}
        {state.error !== null && <ErrorMessage compact>{state.error}</ErrorMessage>}
        {offerGenerate && (
          <Button ref={generateRef} onClick={generate} disabled={state.generating}>
            {t('video.summaryGenerate')}
          </Button>
        )}
      </div>
      <div role="status">
        {state.generating && (
          <div className="ui-loading">
            <p>{t('video.summaryGenerating')}</p>
          </div>
        )}
      </div>
    </section>
  );
}
