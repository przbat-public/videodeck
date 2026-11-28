import { describe, expect, it } from 'vitest';
import type { VideoSummaryAction, VideoSummaryState } from './videoSummaryReducer';
import { initialState, VideoSummaryActionType, videoSummaryReducer } from './videoSummaryReducer';

/** Nothing read, nothing offered, nothing running */
const IDLE: VideoSummaryState = {
  summary: null,
  truncated: false,
  canGenerate: false,
  loading: false,
  generating: false,
  error: null,
};

describe('videoSummaryReducer', () => {
  it('starts idle with nothing to show or offer', () => {
    expect(initialState).toEqual(IDLE);
  });

  it('FETCH_SUMMARY_START clears a previous error', () => {
    const state = videoSummaryReducer(
      { ...IDLE, error: 'rate limited' },
      { type: VideoSummaryActionType.FETCH_SUMMARY_START },
    );

    expect(state).toEqual({ ...IDLE, loading: true });
  });

  it('FETCH_SUMMARY_START keeps a summary already on screen', () => {
    const state = videoSummaryReducer(
      { ...IDLE, summary: 'old summary' },
      { type: VideoSummaryActionType.FETCH_SUMMARY_START },
    );

    expect(state).toEqual({ ...IDLE, summary: 'old summary', loading: true });
  });

  it('FETCH_SUMMARY_SUCCESS shows a stored summary and its truncated flag', () => {
    const state = videoSummaryReducer(
      { ...IDLE, loading: true },
      {
        type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS,
        payload: { status: 'ready', summary: 'A summary', truncated: true },
      },
    );

    expect(state).toEqual({ ...IDLE, summary: 'A summary', truncated: true });
  });

  it('FETCH_SUMMARY_SUCCESS offers the button when nothing is stored and the server can make it', () => {
    const state = videoSummaryReducer(
      { ...IDLE, loading: true },
      { type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS, payload: { status: 'none', canGenerate: true } },
    );

    expect(state).toEqual({ ...IDLE, canGenerate: true });
  });

  it('FETCH_SUMMARY_SUCCESS offers nothing when the server has no provider', () => {
    const state = videoSummaryReducer(
      { ...IDLE, loading: true },
      { type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS, payload: { status: 'none', canGenerate: false } },
    );

    expect(state).toEqual(IDLE);
  });

  it('FETCH_SUMMARY_SUCCESS after a click drops the offer and the busy flag', () => {
    const state = videoSummaryReducer(
      { ...IDLE, canGenerate: true, generating: true },
      { type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS, payload: { status: 'ready', summary: 'Made' } },
    );

    expect(state).toEqual({ ...IDLE, summary: 'Made' });
  });

  it('GENERATE_SUMMARY_START marks the POST as running and clears a previous error', () => {
    const state = videoSummaryReducer(
      { ...IDLE, canGenerate: true, error: 'x' },
      { type: VideoSummaryActionType.GENERATE_SUMMARY_START },
    );

    expect(state).toEqual({ ...IDLE, canGenerate: true, generating: true });
  });

  it('FETCH_SUMMARY_ERROR stops both requests, stores the message and keeps the offer', () => {
    const state = videoSummaryReducer(
      { ...IDLE, canGenerate: true, loading: true, generating: true },
      { type: VideoSummaryActionType.FETCH_SUMMARY_ERROR, payload: 'boom' },
    );

    expect(state).toEqual({ ...IDLE, canGenerate: true, error: 'boom' });
  });

  it('RESET goes back to the initial state', () => {
    const state = videoSummaryReducer(
      { summary: 'A summary', truncated: true, canGenerate: true, loading: true, generating: true, error: 'boom' },
      { type: VideoSummaryActionType.RESET },
    );

    expect(state).toEqual(initialState);
  });

  it('returns the same state for an unknown action', () => {
    const current = { ...IDLE };
    const state = videoSummaryReducer(current, { type: 'NOPE' } as unknown as VideoSummaryAction);

    expect(state).toBe(current);
  });
});
