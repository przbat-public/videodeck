import type { JSX } from 'react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useVideoSummary } from '../hooks/useVideoSummary';
import { Button } from './ui/Button';
import { ErrorMessage } from './ui/ErrorMessage';

interface VideoSummaryProps {
  baseName: string | undefined;
  subtitlePath: string | undefined;
}

/**
 * The AI summary of a video page. Opening the page only reads: a stored
 * summary shows at once, and without one the section offers the button that
 * makes it, when the server has a provider to ask.
 *
 * The status region is mounted with the section, empty until the button's
 * request runs: a live region created together with its text is not
 * announced, so the generating text has to appear inside one already there.
 */
export default function VideoSummary({ baseName, subtitlePath }: VideoSummaryProps): JSX.Element | null {
  const { t } = useTranslation();
  const headingId = useId();
  const { state, generate } = useVideoSummary(baseName, subtitlePath);
  const offerGenerate = state.summary === null && state.canGenerate;

  // Nothing to show yet (the read is in flight) or ever (no subtitles, no provider)
  if (!subtitlePath || (state.summary === null && !offerGenerate && state.error === null)) {
    return null;
  }

  return (
    <section className="video-summary-section" aria-labelledby={headingId} aria-busy={state.generating}>
      <h2 id={headingId}>{t('video.summaryTitle')}</h2>
      {state.summary !== null && (
        <div className="summary-content">
          <p>{state.summary}</p>
          {state.truncated && <p className="summary-truncated-notice">{t('video.summaryTruncated')}</p>}
        </div>
      )}
      {state.error !== null && <ErrorMessage compact>{state.error}</ErrorMessage>}
      {offerGenerate && (
        <Button onClick={generate} disabled={state.generating}>
          {t('video.summaryGenerate')}
        </Button>
      )}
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
