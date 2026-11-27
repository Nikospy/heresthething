/**
 * Story data shape and validation: shared by the extension and the native host, which validates
 * stories before writing a bundle. Lives in `src/shared` because the local program is public
 * and cannot import from the extension (S-37).
 * UI error copy stays in the extension; this module only reports the problem kind (`storyProblem`).
 */
import { isWorkableUrl } from './page-url';
import { STORY_SCREENSHOT_LIMIT, STORY_SCREENSHOT_MAX_WIDTH } from './protocol';

export const STORY_TOOLS = ['strzalka', 'elipsa', 'prostokat', 'pisak', 'tekst'] as const;
export type StoryTool = (typeof STORY_TOOLS)[number];
export type Point = { x: number; y: number; nacisk?: number };
export type Annotation = {
  id: string;
  narzedzie: StoryTool;
  punkty: Point[];
  kolor: string;
  etykieta: string;
  komentarz: string;
};
export type StoryScreenshot = {
  id: string;
  url: string;
  czas: string;
  szerokosc: number;
  wysokosc: number;
  adnotacje: Annotation[];
};
export type Story = {
  id: string;
  zrzuty: StoryScreenshot[];
  cofniete?: StoryScreenshot[][];
  ponowione?: StoryScreenshot[][];
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isBoundedString = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;
const isId = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(v);
const isUnitNumber = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

export function areScreenshotsValid(v: unknown): v is StoryScreenshot[] {
  if (!Array.isArray(v) || v.length > STORY_SCREENSHOT_LIMIT) return false;
  const ids = new Set<string>();
  let points = 0;
  let count = 0;
  for (const shot of v) {
    if (
      !isRecord(shot) ||
      !isId(shot.id) ||
      ids.has(shot.id as string) ||
      !isBoundedString(shot.url, 2048) ||
      !isWorkableUrl(shot.url as string) ||
      !isBoundedString(shot.czas, 80) ||
      !Number.isInteger(shot.szerokosc) ||
      (shot.szerokosc as number) < 1 ||
      (shot.szerokosc as number) > STORY_SCREENSHOT_MAX_WIDTH ||
      !Number.isInteger(shot.wysokosc) ||
      (shot.wysokosc as number) < 1 ||
      (shot.wysokosc as number) > 16384 ||
      !Array.isArray(shot.adnotacje)
    ) {
      return false;
    }
    ids.add(shot.id as string);
    for (const ann of shot.adnotacje) {
      if (
        !isRecord(ann) ||
        !isId(ann.id) ||
        ids.has(ann.id as string) ||
        !STORY_TOOLS.includes(ann.narzedzie as StoryTool) ||
        !Array.isArray(ann.punkty) ||
        ann.punkty.length < 1 ||
        (ann.narzedzie !== 'pisak' && ann.punkty.length !== (ann.narzedzie === 'tekst' ? 1 : 2)) ||
        !ann.punkty.every(p => isRecord(p) && isUnitNumber(p.x) && isUnitNumber(p.y) && (p.nacisk === undefined || isUnitNumber(p.nacisk))) ||
        typeof ann.kolor !== 'string' ||
        !/^#[0-9a-f]{6}$/i.test(ann.kolor) ||
        !isBoundedString(ann.etykieta, 200) ||
        !isBoundedString(ann.komentarz, 2000)
      ) {
        return false;
      }
      ids.add(ann.id as string);
      points += ann.punkty.length;
      count++;
    }
  }
  return points <= 5000 && count <= 64;
}

export function isStoryValid(v: unknown): v is Story {
  return (
    isRecord(v) &&
    isId(v.id) &&
    areScreenshotsValid(v.zrzuty) &&
    ['cofniete', 'ponowione'].every(k => v[k] === undefined || (Array.isArray(v[k]) && v[k].length <= 50 && v[k].every(areScreenshotsValid)))
  );
}

export function numberStory(story?: Story) {
  let number = 0;
  return (story?.zrzuty ?? []).map(shot => ({
    ...shot,
    adnotacje: shot.adnotacje.map(ann => ({ ...ann, numer: ++number })),
  }));
}

/** First reason a story cannot be sent; `number` is the screenshot or annotation number. */
export type StoryProblem =
  | { kind: 'noScreenshots' }
  | { kind: 'screenshotWithoutAnnotations'; number: number }
  | { kind: 'annotationWithoutComment'; number: number }
  | { kind: 'annotationBrokenReference'; number: number };

export function storyProblem(story?: Story): StoryProblem | null {
  if (!story) return null;
  if (!story.zrzuty.length) return { kind: 'noScreenshots' };
  const list = numberStory(story).flatMap(shot => shot.adnotacje);
  for (const [i, shot] of story.zrzuty.entries()) {
    if (!shot.adnotacje.length) return { kind: 'screenshotWithoutAnnotations', number: i + 1 };
  }
  for (const ann of list) {
    if (!ann.komentarz.trim()) return { kind: 'annotationWithoutComment', number: ann.numer };
    if ([...ann.komentarz.matchAll(/\[\[([^\]]+)\]\]/g)].some(m => !/^\d+$/.test(m[1] ?? '') && !list.some(b => b.id === m[1]))) {
      return { kind: 'annotationBrokenReference', number: ann.numer };
    }
  }
  return null;
}
