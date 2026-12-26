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
import { StorageManager } from '../../../core/storage/storage-manager';
import { UiActionService } from '../../../core/ui/ui-action.service';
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

const TTS_DEBUG = true;
const VAD_THRESHOLD = 0.03; // tang neu AI tu ngat, giam neu kho ngat
const ttsLog = (...a: unknown[]) => { if (TTS_DEBUG) console.log('[TTS]', ...a); };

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
  private readonly storage = inject(StorageManager);
  private readonly uiActions = inject(UiActionService);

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
  private destroyed = false;
  private finishedSpeechRunId = -1;
  private voiceHandshakeComplete = false;
  private pendingPcmWrites = 0;
  private pcmDecodeChain: Promise<void> = Promise.resolve();
  private pcmRemainderByte: number | null = null;
  private recognitionRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private mouthTimer: ReturnType<typeof setInterval> | null = null;
  private demoSpeakTimer: ReturnType<typeof setTimeout> | null = null;
  private speechRunId = 0;
  private voiceSocket: WebSocket | null = null;
  private voiceReady = false;
  private voiceReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private audioCtx: AudioContext | null = null;
  private activeAudioSource: AudioBufferSourceNode | null = null;
  private pcmAudioQueue: Array<{ id: number; text: string; buffer: AudioBuffer }> = [];
  private isPlayingPcm = false;
  private pendingAudioMeta: { id: number; text: string; sampleRate: number } | null = null;
  private activeChunks: string[] = [];
  private nextEnqueueIdx = 0;
  private allServerChunksDone = false;
  private pendingVoiceCancels = 0;
  private pcmParts: ArrayBuffer[] = [];
  private vadStream: MediaStream | null = null;
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private handsFreeMode = false;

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

      this.connectVoiceSocket();
    });
  }

  ngOnDestroy(): void {
    this.handsFreeMode = false;
    this.stopVad();
    this.chatAbort?.abort();
    this.stopSpeaking();
    this.stopSpeechRecognition();
    if (this.voiceReconnectTimer) {
      clearTimeout(this.voiceReconnectTimer);
      this.voiceReconnectTimer = null;
    }
    if (this.voiceSocket) {
      try {
        this.voiceSocket.close();
      } catch {
      }
      this.voiceSocket = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
  }

  protected setTvMode(mode: TvMode): void {
    this.tvMode.set(mode);
  }


  protected toggleVoice(): void {
    const next = !this.voiceEnabled();
    this.voiceEnabled.set(next);

    if (!next) {
      this.stopSpeaking();
    }
  }

  
  protected onMicButton(): void {
    if (this.aiMood() !== 'speaking') {
      this.toggleListening();
      return;
    }

    this.stopSpeaking();
    if (this.handsFreeMode) {
      this.beginRecognitionSession();
    }
  }

  protected toggleListening(): void {
    if (this.handsFreeMode || this.aiMood() === 'listening') {
      this.handsFreeMode = false;
    this.stopVad();
      this.stopSpeechRecognition();
      this.aiMood.set('idle');
      return;
    }

    const SpeechRecognitionCtor =
      typeof window !== 'undefined'
        ? (window as any).SpeechRecognition ||
          (window as any).webkitSpeechRecognition
        : null;

    if (!SpeechRecognitionCtor) {
      this.aiSubtitle.set(
        'Браузер не поддерживает голосовой ввод — введите текст справа!',
      );
      return;
    }

    this.handsFreeMode = true;
    void this.startVad();
    this.beginRecognitionSession();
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
        case 'theme.clear':
          this.playground.clearOverlay();
          break;
        case 'ui':
          this.uiActions.run(event.action, event.args);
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
      await this.api.chat(clean, this.conversationId, handleEvent, this.chatAbort.signal, { ...this.uiActions.snapshot() });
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
    ttsLog('CP5 stop', this.speechRunId);
    this.speechRunId++;

    if (this.demoSpeakTimer) {
      clearTimeout(this.demoSpeakTimer);
      this.demoSpeakTimer = null;
    }

    this.pcmAudioQueue.length = 0;
    this.isPlayingPcm = false;
    this.pendingAudioMeta = null;
    this.pcmRemainderByte = null;
    this.activeChunks = [];
    this.nextEnqueueIdx = 0;
    this.allServerChunksDone = false;

    if (this.activeAudioSource) {
      try {
        this.activeAudioSource.onended = null;
        this.activeAudioSource.stop();
        this.activeAudioSource.disconnect();
      } catch {
      }

      this.activeAudioSource = null;
    }

    if (
      this.voiceSocket &&
      this.voiceSocket.readyState === WebSocket.OPEN
    ) {
      this.voiceSocket.send(
        JSON.stringify({ type: 'cancel' }),
      );
      this.pendingVoiceCancels++;
    }

    this.stopMouthAnimation();

    if (this.aiMood() === 'speaking') {
      this.aiMood.set('idle');
    }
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


  private safeStartRecognition(delayMs = 350): void {
    if (this.destroyed || typeof window === 'undefined') return;

    if (
      !this.handsFreeMode &&
      this.aiMood() !== 'listening'
    ) {
      return;
    }

    if (this.recognitionRestartTimer) {
      clearTimeout(this.recognitionRestartTimer);
    }

    this.recognitionRestartTimer = setTimeout(() => {
      this.recognitionRestartTimer = null;

      if (
        this.destroyed ||
        this.aiBusy() ||
        (!this.handsFreeMode && this.aiMood() !== 'listening')
      ) {
        return;
      }

      this.startFreshRecognition();
    }, delayMs);
  }

  
  private startFreshRecognition(): void {
    if (typeof window === 'undefined' || this.destroyed) return;

    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition;

    if (!SpeechRecognitionCtor) return;

    this.stopSpeechRecognition();

    const rec = new SpeechRecognitionCtor();

    rec.lang = 'ru-RU';
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    this.recognition = rec;

    rec.onresult = (event: any) => {
      if (this.recognition !== rec) return;

      let interim = '';
      let finalText = '';

      for (
        let i = event.resultIndex;
        i < event.results.length;
        i++
      ) {
        const transcript = event.results[i][0].transcript;

        if (event.results[i].isFinal) {
          finalText += transcript;
        } else {
          interim += transcript;
        }
      }

      const liveText = (finalText || interim).trim();

      if (!liveText) return;

      if (this.aiMood() === 'speaking') {
        const words = liveText.split(/\s+/).filter(Boolean);
        const enoughSpeech =
          words.length >= 2 || liveText.length >= 7;

        if (!enoughSpeech) return;

        this.stopSpeaking();
        this.aiMood.set('listening');
        this.aiSubtitle.set('Слушаю вас…');
      }

      if (interim) {
        this.userTranscript.set(interim);
      }

      if (finalText.trim()) {
        const question = finalText.trim();

        this.userTranscript.set(question);
        this.stopSpeechRecognition();

        void this.askAiAvatar(question);
      }
    };

    rec.onerror = (event: any) => {
      if (this.recognition !== rec) return;

      if (
        event?.error === 'no-speech' ||
        event?.error === 'aborted'
      ) {
        return;
      }

      if (this.handsFreeMode && !this.aiBusy()) {
        this.safeStartRecognition(500);
        return;
      }

      if (this.aiMood() === 'listening') {
        this.aiMood.set('idle');
        this.aiSubtitle.set(
          'Не удалось распознать речь. Попробуйте ещё раз!',
        );
      }
    };

    rec.onend = () => {
      if (this.recognition !== rec) return;

      this.recognition = null;

      if (this.handsFreeMode && !this.aiBusy()) {
        this.safeStartRecognition(350);
        return;
      }

      if (this.aiMood() === 'listening') {
        this.aiMood.set('idle');
      }
    };

    try {
      rec.start();
    } catch {
      this.recognition = null;

      if (this.handsFreeMode) {
        this.safeStartRecognition(500);
      }
    }
  }

  
  private async startVad(): Promise<void> {
    if (this.vadTimer || !navigator.mediaDevices) return;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      console.warn('VAD:', err);
      return;
    }

    const ctx = await this.ensureAudioContext();
    if (!ctx || !this.handsFreeMode || this.vadTimer) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    let hits = 0;
    let ticks = 0;

    this.vadStream = stream;
    ttsLog('CP10 mic on');
    this.vadTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(data);
      const rms = Math.sqrt(data.reduce((sum, v) => sum + v * v, 0) / data.length);
      if (this.aiMood() === 'speaking' && ++ticks % 5 === 0) ttsLog('CP11 level', rms.toFixed(3), 'nguong', VAD_THRESHOLD);
      hits = this.aiMood() === 'speaking' && rms > VAD_THRESHOLD ? hits + 1 : 0;

      if (hits >= 5) {
        hits = 0;
        ttsLog('CP9 barge-in, rms=', rms.toFixed(3));
        this.stopSpeaking();
        if (this.recognition) {
          this.aiMood.set('listening');
        } else {
          this.beginRecognitionSession();
        }
      }
    }, 50);
  }

  private stopVad(): void {
    if (this.vadTimer) clearInterval(this.vadTimer);
    this.vadTimer = null;
    this.vadStream?.getTracks().forEach((t) => t.stop());
    this.vadStream = null;
  }

  private stopSpeechRecognition(): void {
    if (this.recognitionRestartTimer) {
      clearTimeout(this.recognitionRestartTimer);
      this.recognitionRestartTimer = null;
    }

    const old = this.recognition;
    this.recognition = null;

    if (!old) return;

    old.onresult = null;
    old.onerror = null;
    old.onend = null;

    try {
      old.abort();
    } catch {
    }
  }

    private beginRecognitionSession(): void {
    this.userTranscript.set('');
    this.aiMood.set('listening');
    this.aiSubtitle.set('Говорите, я внимательно слушаю…');
    this.safeStartRecognition(120);
  }

  private sanitizeForTts(chunk: string): string {
    return chunk
      .replace(/…+/g, ',')
      .replace(/[^\p{L}\p{N}\s,.;:!?()'’-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private async ensureAudioContext(): Promise<AudioContext | null> {
    if (typeof window === 'undefined') return null;
    if (!this.audioCtx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return null;
      this.audioCtx = new AudioCtx();
    }
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => undefined);
    }
    return this.audioCtx;
  }


  private connectVoiceSocket(): void {
    if (typeof window === 'undefined' || this.destroyed) return;

    if (
      this.voiceSocket &&
      (
        this.voiceSocket.readyState === WebSocket.OPEN ||
        this.voiceSocket.readyState === WebSocket.CONNECTING
      )
    ) {
      return;
    }

    const token = this.storage.getAccessToken();

    if (!token) return;

    const proto =
      window.location.protocol === 'https:' ? 'wss:' : 'ws:';

    const ws = new WebSocket(
      `${proto}//${window.location.host}/ws/voice`,
    );

    ws.binaryType = 'arraybuffer';
    this.pendingVoiceCancels = 0;

    this.voiceSocket = ws;
    this.voiceReady = false;
    this.voiceHandshakeComplete = false;

    ws.onopen = () => {
      const latestToken = this.storage.getAccessToken();

      if (latestToken) {
        ws.send(JSON.stringify({
          type: 'auth',
          token: latestToken,
        }));
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === 'ready') {
            this.voiceHandshakeComplete = true;
            this.voiceReady = Boolean(msg.available);

            if (this.aiMood() === 'speaking') {
              if (this.voiceReady) {
                this.pumpServerPreload(
                  0,
                  this.speechRunId,
                );
              } else {
                this.playTextOnlyFallback(
                  this.speechRunId,
                );
              }
            }
          }

          ttsLog('CP3 recv', msg.type, msg.id, 'pendingCancel=', this.pendingVoiceCancels);
          if (msg.type === 'cancelled') {
            this.pendingVoiceCancels = Math.max(0, this.pendingVoiceCancels - 1);
            return;
          }
          if (this.pendingVoiceCancels > 0 && /^(audio\.|tts\.)/.test(msg.type)) return;

          if (msg.type === 'audio.start') {
            this.pendingAudioMeta = {
              id: Number(msg.id ?? 0),
              text: String(msg.text ?? ''),
              sampleRate: Number(msg.sampleRate ?? 22050),
            };

            this.pcmRemainderByte = null;
            this.pcmParts = [];
          }

          if (msg.type === 'audio.end') {
            const id = Number(msg.id ?? 0);
            const meta = this.pendingAudioMeta;
            const parts = this.pcmParts.splice(0);

            if (meta && meta.id === id && parts.length > 0) {
              const runId = this.speechRunId;
              this.pendingPcmWrites++;
              this.pcmDecodeChain = this.pcmDecodeChain
                .then(async () =>
                  this.enqueuePcmBuffer(meta.id, meta.text, await new Blob(parts).arrayBuffer(), meta.sampleRate, runId),
                )
                .catch((err) => console.warn('TTS audio:', err))
                .finally(() => {
                  this.pendingPcmWrites = Math.max(0, this.pendingPcmWrites - 1);
                  this.checkSpeechCompletion();
                });
            }

            if (
              this.pendingAudioMeta?.id === id
            ) {
              this.pendingAudioMeta = null;
            }

            if (id >= this.activeChunks.length - 1) {
              this.allServerChunksDone = true;
            }

            this.pcmDecodeChain = this.pcmDecodeChain.then(
              () => {
                this.pcmRemainderByte = null;
                this.checkSpeechCompletion();
              },
            );

            this.pumpServerPreload(
              id + 1,
              this.speechRunId,
            );
          }

          if (msg.type === 'tts.unavailable') {
            this.voiceReady = false;
          }

          if (msg.type === 'error') {
            console.warn('VoiceHub:', msg.message);
          }
        } catch {
        }

        return;
      }

      if (event.data instanceof ArrayBuffer && this.pendingVoiceCancels === 0 && this.pendingAudioMeta) {
        this.pcmParts.push(event.data);
      }
    };

    ws.onclose = () => {
      if (this.destroyed) return;

      this.voiceReady = false;
      this.voiceHandshakeComplete = false;
      this.voiceSocket = null;

      if (this.voiceReconnectTimer) {
        clearTimeout(this.voiceReconnectTimer);
      }

      this.voiceReconnectTimer = setTimeout(
        () => this.connectVoiceSocket(),
        3000,
      );
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {
      }
    };
  }

  
  private async enqueuePcmBuffer(
    id: number,
    text: string,
    arrayBuffer: ArrayBuffer,
    sampleRate: number,
    runId: number,
  ): Promise<void> {
    if (runId !== this.speechRunId) return;

    const ctx = await this.ensureAudioContext();

    if (!ctx || runId !== this.speechRunId) return;

    const incoming = new Uint8Array(arrayBuffer);

    let bytes: Uint8Array;

    if (this.pcmRemainderByte !== null) {
      bytes = new Uint8Array(incoming.length + 1);
      bytes[0] = this.pcmRemainderByte;
      bytes.set(incoming, 1);
      this.pcmRemainderByte = null;
    } else {
      bytes = incoming;
    }

    if (bytes.length % 2 !== 0) {
      this.pcmRemainderByte = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }

    const sampleCount = bytes.length / 2;

    if (sampleCount === 0) return;

    const view = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );

    const audioBuffer = ctx.createBuffer(
      1,
      sampleCount,
      sampleRate,
    );

    const channel = audioBuffer.getChannelData(0);

    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    this.pcmAudioQueue.push({
      id,
      text,
      buffer: audioBuffer,
    });

    this.playNextPcmChunk(runId);
  }

  
  private playNextPcmChunk(runId: number): void {
    if (
      runId !== this.speechRunId ||
      this.isPlayingPcm
    ) {
      return;
    }

    const next = this.pcmAudioQueue.shift();

    if (!next) {
      this.checkSpeechCompletion();
      return;
    }

    if (!this.audioCtx) return;

    this.isPlayingPcm = true;
    ttsLog('CP4 play', runId, next.id, next.text);
    this.aiSubtitle.set(next.text);

    const source = this.audioCtx.createBufferSource();

    source.buffer = next.buffer;
    source.connect(this.audioCtx.destination);

    this.activeAudioSource = source;

    source.onended = () => {
      if (this.activeAudioSource === source) {
        this.activeAudioSource = null;
      }

      this.isPlayingPcm = false;

      if (runId !== this.speechRunId) return;

      this.pumpServerPreload(next.id, runId);
      this.playNextPcmChunk(runId);
      this.checkSpeechCompletion();
    };

    source.start();
  }

    private pumpServerPreload(currentIndex: number, runId: number): void {
    if (
      runId !== this.speechRunId ||
      !this.voiceSocket ||
      this.voiceSocket.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const preloadDepth = 2;
    while (
      this.nextEnqueueIdx < this.activeChunks.length &&
      this.nextEnqueueIdx <= currentIndex + preloadDepth
    ) {
      const idx = this.nextEnqueueIdx++;
      const chunk = this.activeChunks[idx];
      const speechText = this.sanitizeForTts(chunk) || chunk;
      const lang = /[\u0400-\u04FF]/.test(this.activeChunks.join(' ')) ? 'ru' : 'en';
        ttsLog('CP2 send', idx, lang, speechText);
      this.voiceSocket.send(
        JSON.stringify({
          type: 'speak',
          id: idx,
          text: speechText,
          lang,
          rate: Math.min(3, Math.max(0.25, this.speed())),
        }),
      );
    }
  }


  private checkSpeechCompletion(): void {
    if (
      !this.isPlayingPcm &&
      this.pcmAudioQueue.length === 0 &&
      this.pendingPcmWrites === 0 &&
      this.allServerChunksDone
    ) {
      this.finishSpeakingTurn();
    }
  }

  
  private finishSpeakingTurn(): void {
    if (this.finishedSpeechRunId === this.speechRunId) {
      return;
    }

    this.finishedSpeechRunId = this.speechRunId;

    this.stopMouthAnimation();

    if (this.handsFreeMode) {
      this.beginRecognitionSession();
    } else {
      this.aiMood.set('idle');
    }
  }

  
  private speakReply(text: string): void {
    const cleanText = text.replace(/[*#`]/g, '').trim();
    const chunks = this.buildSubtitleChunks(cleanText);
    const runId = ++this.speechRunId;
    ttsLog('CP1 reply', runId, chunks);

    this.stopMouthAnimation();

    this.pcmAudioQueue.length = 0;
    this.isPlayingPcm = false;
    this.pendingAudioMeta = null;
    this.pcmRemainderByte = null;
    this.activeChunks = chunks;
    this.nextEnqueueIdx = 0;
    this.allServerChunksDone = false;

    if (this.activeAudioSource) {
      try {
        this.activeAudioSource.onended = null;
        this.activeAudioSource.stop();
        this.activeAudioSource.disconnect();
      } catch {
      }

      this.activeAudioSource = null;
    }

    if (chunks.length === 0) {
      this.aiSubtitle.set(text);
      this.finishSpeakingTurn();
      return;
    }

    this.aiMood.set('speaking');
    this.startMouthAnimation();
    this.aiSubtitle.set(chunks[0]);

    if (!this.voiceEnabled()) {
      this.playTextOnlyFallback(runId);
      return;
    }

    void this.ensureAudioContext();

    if (
      this.voiceSocket?.readyState === WebSocket.OPEN &&
      this.voiceHandshakeComplete
    ) {
      if (this.voiceReady) {
        this.voiceSocket.send(
          JSON.stringify({ type: 'cancel' }),
        );
        this.pendingVoiceCancels++;

        this.pumpServerPreload(0, runId);
      } else {
        this.playTextOnlyFallback(runId);
      }

      if (this.handsFreeMode) {
        this.safeStartRecognition(250);
      }

      return;
    }

    this.connectVoiceSocket();

    if (!this.voiceSocket) {
      this.playTextOnlyFallback(runId);
    }
  }

  private playTextOnlyFallback(
    runId: number,
    startIndex = 0,
  ): void {
    const chunks = this.activeChunks;

    const next = (index: number): void => {
      if (runId !== this.speechRunId) return;

      if (index >= chunks.length) {
        this.allServerChunksDone = true;
        this.checkSpeechCompletion();

        if (!this.isPlayingPcm) {
          this.finishSpeakingTurn();
        }

        return;
      }

      this.aiSubtitle.set(chunks[index]);

      this.simulateChunkDelay(chunks[index], () => {
        next(index + 1);
      });
    };

    next(startIndex);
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
    this.mouthTimer = setInterval(() => {
      this.mouthOpen.set((Math.floor(Math.random() * 3) + 1) as 0 | 1 | 2 | 3);
    }, 105);
  }

  private stopMouthAnimation(): void {
    if (this.mouthTimer) {
      clearInterval(this.mouthTimer);
      this.mouthTimer = null;
    }
    this.mouthOpen.set(0);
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
