import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import type { MockResponse } from '../test/fetchMock';
import { installFetchMock } from '../test/fetchMock';
import { toast } from '../test/toastMock';
import VideoSummary from './VideoSummary';

const json = (body: unknown, status = 200): MockResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const fetchMock = installFetchMock();

describe('VideoSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  it('renders nothing without a subtitle file', () => {
    const { container } = render(<VideoSummary baseName="video1" subtitlePath={undefined} />);

    expect(container.innerHTML).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing when the server has no provider to make a summary', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: false }));

    const { container } = render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    // act waits a macrotask before it returns, so the read's answer is on screen by then
    await act(async () => {
      /* only the flush */
    });

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('heading', { name: i18n.t('video.summaryTitle') })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows a failed read inline, under the heading and without the button', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('errors.loadSummary'));
    expect(screen.getByRole('heading', { name: i18n.t('video.summaryTitle') })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeNull();
  });

  it('offers the generate button and shows the summary after the click', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    // The POST waits until the test answers it, so the busy state can be seen
    let answer: (response: MockResponse) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<MockResponse>((resolve) => {
          answer = resolve;
        }),
    );
    const user = userEvent.setup();

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);

    const button = await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The live region is in the tree before it has anything to say, so the
    // text that appears in it is announced
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();

    await user.click(button);

    // Still the same region node, now holding the text: a live region that
    // mounts together with its text is not announced
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent(i18n.t('video.summaryGenerating'));
    // aria-busy marks only the part the request replaces, never the whole
    // section. The live region sits outside that part, so a screen reader
    // reads its text as it arrives
    const region = screen.getByRole('region', { name: i18n.t('video.summaryTitle') });
    const busy = region.querySelector('[aria-busy]');
    expect(region).not.toHaveAttribute('aria-busy');
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy).toContainElement(button);
    expect(busy).not.toContainElement(status);
    expect(region).toContainElement(status);
    expect(button).toBeDisabled();

    answer(json({ status: 'ready', summary: 'Video is about hedgehogs.' }));

    const summary = await screen.findByText('Video is about hedgehogs.');
    expect(screen.queryByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeNull();
    // The button went with the request, so focus moves to what it brought
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toContainElement(summary);
    expect(busy).toHaveAttribute('aria-busy', 'false');
    expect(busy).toContainElement(summary);
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
    expect(toast.loading).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('renders a stored summary without offering the button', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'Video is about hedgehogs.' }));

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);

    expect(await screen.findByText('Video is about hedgehogs.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: i18n.t('video.summaryTitle') })).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('video.summaryTruncated'))).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeNull();
    // A read on mount moves no focus: only the button's answer does
    expect(document.activeElement).toBe(document.body);
  });

  it('shows a notice when the summary was truncated', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'Short summary.', truncated: true }));

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);

    expect(await screen.findByText('Short summary.')).toBeInTheDocument();
    expect(screen.getByText(i18n.t('video.summaryTruncated'))).toBeInTheDocument();
  });

  it('reads the truncation notice together with the summary it focuses', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'Short summary.', truncated: true }));
    const user = userEvent.setup();

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);
    await user.click(await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') }));

    const summary = await screen.findByText('Short summary.');
    // A screen reader reads out the element that has focus, so that element
    // contains the truncation notice too
    expect(document.activeElement).toContainElement(summary);
    expect(document.activeElement).toContainElement(screen.getByText(i18n.t('video.summaryTruncated')));
  });

  it.each([
    ['a summary', json({ status: 'ready', summary: 'Video is about hedgehogs.' })],
    ['a failure', json({ error: 'boom' }, 500)],
  ])('leaves focus on the control the user moved to before %s arrived', async (_answer, reply) => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    let answer: (response: MockResponse) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<MockResponse>((resolve) => {
          answer = resolve;
        }),
    );
    const user = userEvent.setup();

    render(
      <>
        <VideoSummary baseName="video1" subtitlePath="video1.vtt" />
        <button type="button">Play</button>
      </>,
    );
    await user.click(await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') }));
    // The provider can take a minute, and meanwhile the user moves focus
    // elsewhere, to the player for example
    const elsewhere = screen.getByRole('button', { name: 'Play' });
    elsewhere.focus();
    answer(reply);

    await waitFor(() => {
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });
    expect(document.activeElement).toBe(elsewhere);
  });

  it('shows a compact error when generating fails and keeps the button', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    let answer: (response: MockResponse) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<MockResponse>((resolve) => {
          answer = resolve;
        }),
    );
    const user = userEvent.setup();

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);
    await user.click(await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') }));
    // A browser takes focus off a control that turns disabled, and jsdom does
    // the same at its next rendering update
    await waitFor(() => {
      expect(document.activeElement).toBe(document.body);
    });
    answer(json({ error: 'boom' }, 500));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(i18n.t('video.summaryFailed'));
    // The inline form inside the section, not the full-width page banner
    expect(alert).toHaveClass('ui-error-message--compact');
    const button = screen.getByRole('button', { name: i18n.t('video.summaryGenerate') });
    expect(button).toBeEnabled();
    // Focus is back on the button, which lost it when it turned disabled, ready
    // for a retry
    expect(document.activeElement).toBe(button);
    const region = screen.getByRole('region', { name: i18n.t('video.summaryTitle') });
    expect(region).not.toHaveAttribute('aria-busy');
    expect(button.closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  });
});
