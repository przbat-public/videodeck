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
 * Whether the request left keyboard focus in no useful place: on the page
 * body, or still inside the section (a browser that keeps focus on a button
 * after disabling it leaves focus there)
 */
function focusWasDropped(section: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || (section?.contains(active) ?? false);
}

/**
 * The AI summary section of a video page. Opening the page only reads the
 * stored summary (a GET), which shows at once. When none is stored, the
 * section shows the "Generate summary" button, but only if the server has an
 * AI provider configured.
 *
 * The `role="status"` live region (an element whose new text a screen reader
 * reads out) is mounted with the section and stays empty until the button's
 * request runs. A live region added to the page together with its text is not
 * announced, so "Generating summary..." has to appear inside a region that is
 * already there. That region sits outside the `aria-busy` wrapper, which holds
 * the summary, the error and the button, the parts the request replaces. A
 * screen reader may hold back every change inside a busy element until it is
 * no longer busy, so a status text placed inside it would come and go unread.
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

  // The request disables the button, and focus falls to the page body. When
  // the POST answers, focus moves to a useful place: the new summary, which a
  // screen reader reads out as it receives focus, or the button again so the
  // user can retry. The GET when the page opens never moves focus. Neither
  // does an answer that arrives after the user has moved focus elsewhere, and
  // the page does not scroll back to the section either.
  useEffect(() => {
    if (wasGeneratingRef.current && !state.generating && focusWasDropped(sectionRef.current)) {
      (state.summary === null ? generateRef.current : summaryRef.current)?.focus({ preventScroll: true });
    }
    wasGeneratingRef.current = state.generating;
  }, [state.generating, state.summary]);

  // Nothing to show yet (the GET is still running) or at all (no subtitles, or no AI provider configured)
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
