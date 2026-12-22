import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnDestroy,
  signal,
  viewChild,
} from '@angular/core';
import { AiApi } from '../../../core/ai/ai-api.service';
import { ChatEvent, PlaygroundInfo } from '../../../core/ai/ai.models';
import { PlaygroundService } from '../playground.service';
import { SceneView } from '../scene-view/scene-view';

const EXAMPLES = [
  '3 красных шара прыгают',
  'солнечная система с 5 планетами',
  'дождь',
  'сердце бьётся «Люблю»',
  'светофор',
  'волна из точек',
  'загрузка',
];

const STS_EXAMPLES = [
  'Привет! Кто ты и что умеешь?',
  'Сколько студентов сейчас в базе?',
  '/stats group',
  '/idiot 3 красных шара прыгают',
];

const SPEEDS = [0.25, 0.5, 1, 2, 3];

export type TvMode = 'scene' | 'ai';
export type AiMood = 'idle' | 'listening' | 'thinking' | 'speaking';

@Component({
  selector: 'app-playground-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SceneView],
  templateUrl: './playground-page.html',
  styleUrl: './playground-page.scss',
})
export class PlaygroundPage implements OnDestroy {
  protected readonly playground = inject(PlaygroundService);
  private readonly api = inject(AiApi);

  protected readonly stage = viewChild(SceneView);
  protected readonly examples = EXAMPLES;
  protected readonly stsExamples = STS_EXAMPLES;
  protected readonly speeds = SPEEDS;
  protected readonly prompt = signal('');
  protected readonly speed = signal(1);
  protected readonly info = signal<PlaygroundInfo | null>(null);
  protected readonly manualJson = signal('');
  protected readonly copied = signal(false);

  protected readonly tvMode = signal<TvMode>('ai');
  protected readonly aiMood = signal<AiMood>('idle');
  protected readonly mouthOpen = signal<0 | 1 | 2 | 3>(0);
  protected readonly aiSubtitle = signal('Привет! Нажми «Говорить (STS)» или напиши мне.');
  protected readonly userTranscript = signal('');
  protected readonly voiceEnabled = signal(true);
  protected readonly aiBusy = signal(false);

  private conversationId: string | null = null;
  private chatAbort: AbortController | null = null;
  private recognition: any = null;
  private mouthTimer: ReturnType<typeof setInterval> | null = null;
  private demoSpeakTimer: ReturnType<typeof setTimeout> | null = null;
  private speechRunId = 0;

  protected readonly sceneJson = computed(() => {
    const scene = this.playground.scene();
    return scene
      ? JSON.stringify(
          scene,
          (_key, value) => (value === Number.POSITIVE_INFINITY ? 'infinite' : value),
          2,
        )
      : '';
  });

  protected readonly originText = computed(() => {
    const origin = this.playground.origin();
    if (!origin) return '';
    switch (origin.source) {
      case 'template':
        return `шаблон «${origin.template}»`;
      case 'scene':
        return 'сцена, написанная моделью';
      case 'fallback':
        return `запасной шаблон «${origin.template}» (модель не справилась)`;
      default:
        return 'вставлено вручную';
    }
  });

  protected readonly aiStatusLabel = computed(() => {
    switch (this.aiMood()) {
      case 'listening':
        return 'Слушаю вас…';
      case 'thinking':
        return 'Думаю над ответом…';
      case 'speaking':
        return 'Говорю…';
      default:
        return 'В эфире · Готов к диалогу';
    }
  });

  constructor() {
    afterNextRender(() => {
      this.api
        .playgroundInfo()
        .then((info) => this.info.set(info))
        .catch(() => undefined);

      this.initSpeechRecognition();
    });
  }

  ngOnDestroy(): void {
    this.chatAbort?.abort();
    this.stopMouthAnimation();
    this.stopSpeechRecognition();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  protected setTvMode(mode: TvMode): void {
    this.tvMode.set(mode);
  }

  protected toggleVoice(): void {
    const next = !this.voiceEnabled();
    this.voiceEnabled.set(next);
    if (!next && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      this.stopSpeaking();
    }
  }

  protected toggleListening(): void {
    if (this.aiMood() === 'listening') {
      this.stopSpeechRecognition();
      this.aiMood.set('idle');
      return;
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.stopMouthAnimation();

    if (!this.recognition) {
      this.aiSubtitle.set('Браузер не поддерживает голосовой ввод — введите текст справа!');
      return;
    }

    try {
      this.userTranscript.set('');
      this.aiMood.set('listening');
      this.aiSubtitle.set('Говорите, я внимательно слушаю…');
      this.recognition.start();
    } catch {
      this.aiMood.set('idle');
    }
  }

  protected onPrompt(event: Event): void {
    this.prompt.set((event.target as HTMLInputElement).value);
  }

  protected async run(text: string = this.prompt()): Promise<void> {
    const prompt = text.trim();
    if (prompt === '' || this.playground.busy() || this.aiBusy()) return;
    this.prompt.set(prompt);

    if (this.tvMode() === 'ai') {
      await this.askAiAvatar(prompt);
      return;
    }

    await this.playground.generate(prompt);
  }

  protected async askAiAvatar(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean || this.aiBusy()) return;

    this.stopSpeechRecognition();
    this.chatAbort?.abort();
    this.chatAbort = new AbortController();

    this.userTranscript.set(clean);
    this.prompt.set('');
    this.playground.error.set(null);
    this.aiBusy.set(true);
    this.aiMood.set('thinking');
    this.aiSubtitle.set('Обрабатываю запрос…');

    let streamedText = '';
    let streamError = '';
    let pushedScene = false;

    const handleEvent = (event: ChatEvent) => {
      switch (event.type) {
        case 'meta':
          if (event.conversationId) {
            this.conversationId = event.conversationId;
          }
          break;
        case 'status':
          if (!streamedText) {
            this.aiSubtitle.set(event.text);
          }
          break;
        case 'tool.start':
          if (!streamedText) {
            this.aiSubtitle.set(`Выполняю инструмент: ${event.name}…`);
          }
          break;
        case 'delta':
          streamedText += event.text;
          break;
        case 'retract':
          streamedText = '';
          this.aiSubtitle.set('Уточняю ответ…');
          break;
        case 'playground':
          if (!event.overlay) {
            const scene = this.playground.push(event.scene, {
              source:
                event.source === 'template' ||
                event.source === 'scene' ||
                event.source === 'fallback'
                  ? event.source
                  : 'scene',
              template: event.template,
              notes: event.notes ?? [],
            });
            if (scene) {
              pushedScene = true;
            }
          }
          break;
        case 'cleared':
          this.conversationId = null;
          break;
        case 'error':
          streamError = event.message;
          break;
      }
    };

    try {
      await this.api.chat(clean, this.conversationId, handleEvent, this.chatAbort.signal);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        streamError = err instanceof Error ? err.message : 'Сервис недоступен';
      }
    } finally {
      this.aiBusy.set(false);
    }

    const finalReply =
      streamedText.trim() ||
      (pushedScene
        ? 'Готово! Переключаю телевизор на сцену и запускаю анимацию.'
        : streamError
          ? this.buildLocalFallbackReply(clean)
          : 'Готово!');

    if (pushedScene) {
      this.tvMode.set('scene');
    }

    this.speakReply(finalReply);
  }

  protected stopSpeaking(): void {
    this.speechRunId++;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.stopMouthAnimation();
    this.aiMood.set('idle');
  }

  protected onSpeed(event: Event): void {
    this.speed.set(Number((event.target as HTMLSelectElement).value));
  }

  protected onManual(event: Event): void {
    this.manualJson.set((event.target as HTMLTextAreaElement).value);
  }

  protected showManual(): void {
    try {
      this.playground.push(JSON.parse(this.manualJson()), {
        source: 'manual',
        template: null,
        notes: [],
      });
      this.tvMode.set('scene');
    } catch {
      this.playground.error.set('Это не JSON.');
    }
  }

  protected async copyJson(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.sceneJson());
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 1500);
    } catch {
      // clipboard may be blocked
    }
  }

  private initSpeechRecognition(): void {
    if (typeof window === 'undefined') return;
    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) return;

    const rec = new SpeechRecognitionCtor();
    rec.lang = 'ru-RU';
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event: any) => {
      let interim = '';
      let finalText = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalText += transcript;
        } else {
          interim += transcript;
        }
      }
      if (interim) {
        this.userTranscript.set(interim);
      }
      if (finalText.trim()) {
        this.askAiAvatar(finalText.trim());
      }
    };

    rec.onerror = () => {
      if (this.aiMood() === 'listening') {
        this.aiMood.set('idle');
        this.aiSubtitle.set('Не удалось распознать речь. Попробуйте ещё раз!');
      }
    };

    rec.onend = () => {
      if (this.aiMood() === 'listening') {
        this.aiMood.set('idle');
      }
    };

    this.recognition = rec;
  }

  private stopSpeechRecognition(): void {
    if (!this.recognition) return;
    try {
      this.recognition.stop();
    } catch {
      // ignore
    }
  }

  private buildSubtitleChunks(text: string): string[] {
    const lines = text
      .replace(/\.{2,}/g, '…')
      .split(/\r?\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    if (lines.length === 0) return [];

    const chunks: string[] = [];

    for (const line of lines) {
      const protectedLine = line
        .replace(/^(\d+)\.(?=\s)/, '$1\u0001')
        .replace(/(\s)(\d+)\.(?=\s)/g, '$1\u0002$2\u0001')
        .replace(/\b(т\.д|т\.п|и т\.д|и т\.п|др|пр|г|гг|ул|д|кв|рис|стр|см|руб|коп|млн|млрд|тыс|Mr|Mrs|Ms|Dr|Prof|vs|etc)\./gi, '$1\u0001')
        .replace(/(\d)\.(\d)/g, '$1\u0001$2');

      const listItems = protectedLine
        .split('\u0002')
        .map((item) => item.trim())
        .filter(Boolean);

      for (const item of listItems) {
        const rawSentences = item
          .split(/(?<=[.!?…]+["»”)]*)\s+/)
          .map((s) => s.replace(/\u0001/g, '.').trim())
          .filter(Boolean);

        for (const sentence of rawSentences) {
          const words = sentence.split(/\s+/);
          if (words.length <= 11) {
            chunks.push(sentence);
            continue;
          }

          const clauses = sentence
            .split(/(?<=[,;:\u2014\u2013-])\s+/)
            .map((c) => c.trim())
            .filter(Boolean);

          let buffer = '';
          for (const clause of clauses) {
            if (!buffer) {
              buffer = clause;
              continue;
            }
            const combined = `${buffer} ${clause}`;
            if (combined.split(/\s+/).length <= 10) {
              buffer = combined;
            } else {
              chunks.push(buffer);
              buffer = clause;
            }
          }
          if (buffer) {
            chunks.push(buffer);
          }
        }
      }
    }

    return chunks;
  }

  private sanitizeForTts(chunk: string): string {
    return chunk
      .replace(/…+/g, ',')
      .replace(/[^\p{L}\p{N}\s,.;:!?()-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private speakReply(text: string): void {
    const cleanText = text.replace(/[*#`]/g, '').trim();
    const chunks = this.buildSubtitleChunks(cleanText);
    const runId = ++this.speechRunId;

    this.stopMouthAnimation();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    if (chunks.length === 0) {
      this.aiSubtitle.set(text);
      this.aiMood.set('idle');
      return;
    }

    this.aiMood.set('speaking');
    this.startMouthAnimation();

    const canSpeak =
      this.voiceEnabled() &&
      typeof window !== 'undefined' &&
      'speechSynthesis' in window;

    if (!canSpeak) {
      const playSilentChunk = (index: number): void => {
        if (runId !== this.speechRunId) return;
        if (index >= chunks.length) {
          this.stopMouthAnimation();
          this.aiMood.set('idle');
          return;
        }
        this.aiSubtitle.set(chunks[index]);
        this.simulateChunkDelay(chunks[index], () => playSilentChunk(index + 1));
      };
      playSilentChunk(0);
      return;
    }

    const preloadDepth = 3;
    let nextQueueIndex = 0;

    const enqueueChunk = (index: number): void => {
      if (runId !== this.speechRunId || index >= chunks.length) return;

      const chunk = chunks[index];
      const speechText = this.sanitizeForTts(chunk) || chunk;
      const utterance = new SpeechSynthesisUtterance(speechText);
      utterance.lang = /[а-яА-ЯёЁ]/.test(speechText) ? 'ru-RU' : 'en-US';
      utterance.rate = Math.min(3, Math.max(0.25, this.speed()));
      utterance.pitch = 1.08;

      utterance.onstart = () => {
        if (runId !== this.speechRunId) return;
        this.aiSubtitle.set(chunk);
        while (nextQueueIndex < chunks.length && nextQueueIndex <= index + preloadDepth) {
          enqueueChunk(nextQueueIndex++);
        }
      };

      utterance.onend = () => {
        if (runId !== this.speechRunId) return;
        if (index === chunks.length - 1) {
          this.stopMouthAnimation();
          this.aiMood.set('idle');
        }
      };

      utterance.onerror = () => {
        if (runId !== this.speechRunId) return;
        if (index === chunks.length - 1) {
          this.stopMouthAnimation();
          this.aiMood.set('idle');
        }
      };

      window.speechSynthesis.speak(utterance);
    };

    this.aiSubtitle.set(chunks[0]);
    while (nextQueueIndex < chunks.length && nextQueueIndex < preloadDepth) {
      enqueueChunk(nextQueueIndex++);
    }
  }

  private simulateChunkDelay(chunk: string, done: () => void): void {
    if (this.demoSpeakTimer) {
      clearTimeout(this.demoSpeakTimer);
    }
    const rate = Math.min(3, Math.max(0.25, this.speed()));
    const durationMs = Math.max(550, Math.round((chunk.length * 65) / rate));
    this.demoSpeakTimer = setTimeout(done, durationMs);
  }

  private startMouthAnimation(): void {
    this.stopMouthAnimation();
    const pattern: Array<0 | 1 | 2 | 3> = [0, 1, 2, 3, 2, 1];
    let idx = 0;
    this.mouthTimer = setInterval(() => {
      this.mouthOpen.set(pattern[idx % pattern.length]);
      idx++;
    }, 115);
  }

  private stopMouthAnimation(): void {
    if (this.mouthTimer) {
      clearInterval(this.mouthTimer);
      this.mouthTimer = null;
    }
    if (this.demoSpeakTimer) {
      clearTimeout(this.demoSpeakTimer);
      this.demoSpeakTimer = null;
    }
    this.mouthOpen.set(0);
  }

  private buildLocalFallbackReply(prompt: string): string {
    const lower = prompt.toLowerCase();
    if (lower.includes('привет') || lower.includes('здравствуй')) {
      return 'Привет! Я голосовой ассистент Stupid на экране ретро-телевизора. Задай вопрос или переключи канал на сцену!';
    }
    if (lower.includes('кто ты') || lower.includes('умеешь')) {
      return 'Я голосовой AI-ассистент лаборатории. Я умею отвечать на вопросы о студентах и чате, озвучивать ответы и строить анимации на этом экране.';
    }
    if (lower.startsWith('/idiot') || lower.includes('сцен') || lower.includes('шар')) {
      const scenePrompt = prompt.replace(/^\/idiot\s*/i, '').trim() || prompt;
      this.tvMode.set('scene');
      this.playground.generate(scenePrompt);
      return 'Переключаю телевизор на второй канал и запускаю сцену!';
    }
    return `Вы спросили: «${prompt}». Сейчас сервер модели офлайн, но мой голосовой модуль и анимация речи работают в прямом эфире!`;
  }
}
