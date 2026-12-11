import { describe, expect, it } from 'vitest';
import {
  SEGMENTATION_VERSION,
  SegmentationError,
  segmentTranscript,
} from '@/lib/correction/segmentation';

const RATE = 16000;

function word(text: string, start: number, end: number) {
  return { word: text, start, end, confidence: null };
}

/** A transcript whose segments are sentences, with the VAD regions beside it. */
function transcript(
  regions: [number, number][],
  sentences: ReturnType<typeof word>[][],
) {
  return {
    meta: { duration: 600, generation_params: { mode: 'verbatim' } },
    vad_segments: regions.map(([start, end]) => ({ start, end })),
    segments: sentences.map((list) => ({
      start: list[0].start,
      end: list[list.length - 1].end,
      text: list.map((w) => w.word).join(' '),
      confidence: null,
      words: list,
    })),
  };
}

/** The same regions as a decoded source records them, one segment per chunk. */
function decoded(regions: [number, number][], chunkTexts: string[]) {
  return {
    meta: {
      generation_params: {
        transcription_options: {
          clip_timestamps: regions.map(([start, end]) => ({
            start: start * RATE,
            end: end * RATE,
          })),
        },
      },
    },
    segments: chunkTexts.map((text) => ({ text, words: [] })),
  };
}

const REGIONS: [number, number][] = [
  [1, 6],
  [6.4, 12],
  [14, 20],
  [20.3, 31],
  [33, 36],
];

describe('spans for a source that carries VAD regions but no decoded chunks', () => {
  it('cuts the audio exactly as for a decoded source', () => {
    const fromWords = segmentTranscript(
      transcript(REGIONS, [[word('a', 2, 3)], [word('b', 34, 35)]]),
    );
    const fromChunks = segmentTranscript(decoded(REGIONS, ['x', 'y']));
    expect(fromWords.version).toBe(SEGMENTATION_VERSION);
    expect(fromWords.chunkCount).toBe(fromChunks.chunkCount);
    const cut = (s: (typeof fromWords.spans)[number]) => ({
      chunk: s.chunk,
      firstRegion: s.firstRegion,
      lastRegion: s.lastRegion,
      startSample: s.startSample,
      endSample: s.endSample,
      regions: s.regions,
    });
    expect(fromWords.spans.map(cut)).toEqual(fromChunks.spans.map(cut));
  });

  it('places each word by its start, whichever sentence it came from', () => {
    const { spans } = segmentTranscript(
      transcript(REGIONS, [
        [word('One', 1.2, 2), word('two.', 2, 13.9)],
        [word('Three', 14.1, 15), word('four', 15, 20.3), word('five.', 20.3, 21)],
        [word('Six.', 33.5, 34)],
      ]),
    );
    expect(spans.map((span) => span.text)).toEqual([
      'One two.',
      'Three four five.',
      'Six.',
    ]);
    expect(spans.map((span) => span.wordIndices)).toEqual([[0, 1], [2, 3, 4], [5]]);
  });

  it('keeps a word that starts in a pause with the nearest region, the earlier on a tie', () => {
    const { spans } = segmentTranscript(
      transcript(REGIONS, [
        [word('late', 12.5, 12.8), word('tie', 13, 13.2), word('early', 13.6, 14.2)],
      ]),
    );
    expect(spans.map((span) => span.text)).toEqual(['late tie', 'early', '']);
  });

  it('stores word times inside the region, so a stretched end does not cross the pause', () => {
    const { spans } = segmentTranscript(
      transcript(REGIONS, [[word('long', 11, 14), word('before', 13.9, 14.5)]]),
    );
    expect(spans[0].words).toEqual([
      { word: 'long', start: 11, end: 12, confidence: null },
    ]);
    expect(spans[1].words).toEqual([
      { word: 'before', start: 14, end: 14.5, confidence: null },
    ]);
  });

  it('leaves a span empty where the source has no words', () => {
    const { spans } = segmentTranscript(
      transcript(REGIONS, [[word('only', 34, 35)]]),
    );
    expect(spans.map((span) => span.text)).toEqual(['', '', 'only']);
  });

  it('refuses a source with neither kind of regions', () => {
    const source = transcript(REGIONS, [[word('a', 1, 2)]]);
    for (const vad_segments of [undefined, [], [{ start: 5, end: 5 }], [{ start: -1, end: 2 }]]) {
      let caught: unknown;
      try {
        segmentTranscript({ ...source, vad_segments });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SegmentationError);
      expect((caught as SegmentationError).code).toBe('NO_REGIONS');
    }
  });

  it('leaves out words said where no speech was detected', () => {
    const { spans } = segmentTranscript(
      transcript(
        [
          [2, 6],
          [20, 26],
        ],
        [
          [word('early', 0.5, 0.8), word('One.', 2.5, 3)],
          [word('edge', 7, 7.2), word('quiet', 10, 10.5), word('question?', 11, 11.4)],
          [word('Two.', 21, 22), word('late', 27.5, 28)],
        ],
      ),
    );
    // A second from speech is still placed; further away is no span's audio
    expect(spans.map((span) => span.text)).toEqual(['One. edge', 'Two.']);
    expect(spans.map((span) => span.wordIndices)).toEqual([[1, 2], [5]]);
    expect(spans[0].words.map((w) => w.word)).toEqual(['One.', 'edge']);
  });

  it('refuses a segment whose text has no words to place', () => {
    const source = transcript(REGIONS, [[word('a', 1, 2)]]);
    for (const words of [[], [{ word: ' ', start: 1, end: 2 }], undefined]) {
      let caught: unknown;
      try {
        segmentTranscript({
          ...source,
          segments: [...source.segments, { text: 'Lost.', words }],
        });
      } catch (error) {
        caught = error;
      }
      expect((caught as SegmentationError).code).toBe('TEXT_WITHOUT_WORDS');
    }
    // A segment with neither is nothing to lose
    expect(() =>
      segmentTranscript({
        ...source,
        segments: [...source.segments, { text: ' ', words: [] }],
      }),
    ).not.toThrow();
  });
});
