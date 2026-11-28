import { render, screen } from '@testing-library/react';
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
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    await user.click(button);

    const region = screen.getByRole('region', { name: i18n.t('video.summaryTitle') });
    expect(region).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(i18n.t('video.summaryGenerating'));

    answer(json({ status: 'ready', summary: 'Video is about hedgehogs.' }));

    expect(await screen.findByText('Video is about hedgehogs.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeNull();
    expect(region).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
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
  });

  it('shows a notice when the summary was truncated', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'Short summary.', truncated: true }));

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);

    expect(await screen.findByText('Short summary.')).toBeInTheDocument();
    expect(screen.getByText(i18n.t('video.summaryTruncated'))).toBeInTheDocument();
  });

  it('shows a compact error when generating fails and keeps the button', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    const user = userEvent.setup();

    render(<VideoSummary baseName="video1" subtitlePath="video1.vtt" />);
    await user.click(await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') }));

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('video.summaryFailed'));
    expect(screen.getByRole('button', { name: i18n.t('video.summaryGenerate') })).toBeEnabled();
    expect(screen.getByRole('region', { name: i18n.t('video.summaryTitle') })).toHaveAttribute('aria-busy', 'false');
  });
});
