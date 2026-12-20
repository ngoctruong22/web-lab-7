import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { AiApi } from '../../../core/ai/ai-api.service';
import { OriginalMessage, SourceItem } from '../../../core/ai/ai.models';

/**
 * The messages an answer rests on. For each one: the quote, the author, the date and the message id, so
 * the answer can be checked against the chat. "Исходное сообщение" loads the ORIGINAL message (as the
 * export has it, not the cleaned text) by id: that is how a chunk is traced back to its source.
 */
@Component({
	selector: 'app-source-list',
	changeDetection: ChangeDetectionStrategy.OnPush,
	templateUrl: './source-list.html',
	styleUrl: './source-list.scss',
})
export class SourceList {
	readonly sources = input.required<SourceItem[]>();
	/** 'cited' = the answer cites these; 'retrieved' = the assistant looked at these while answering. */
	readonly kind = input<'cited' | 'retrieved' | null>('cited');
	readonly compact = input(false);

	private readonly api = inject(AiApi);
	protected readonly originals = signal<Record<string, OriginalMessage | 'loading' | 'missing'>>(
		{},
	);

	protected heading(): string {
		return this.kind() === 'retrieved' ? 'Найденные сообщения' : 'Источники';
	}

	protected formatDate(iso: string): string {
		const date = new Date(iso);
		return Number.isNaN(date.getTime())
			? iso
			: date.toLocaleString('ru-RU', {
					day: 'numeric',
					month: 'short',
					year: 'numeric',
					hour: '2-digit',
					minute: '2-digit',
				});
	}

	protected original(id: string): OriginalMessage | null {
		const value = this.originals()[id];
		return value && value !== 'loading' && value !== 'missing' ? value : null;
	}

	protected state(id: string): 'loading' | 'missing' | null {
		const value = this.originals()[id];
		return value === 'loading' || value === 'missing' ? value : null;
	}

	protected async toggleOriginal(id: string): Promise<void> {
		const current = this.originals();
		if (current[id] && current[id] !== 'loading') {
			const next = { ...current };
			delete next[id];
			this.originals.set(next);
			return;
		}
		this.originals.set({ ...current, [id]: 'loading' });
		try {
			const { message } = await this.api.originalMessage(id);
			this.originals.update((value) => ({ ...value, [id]: message }));
		} catch {
			this.originals.update((value) => ({ ...value, [id]: 'missing' }));
		}
	}
}
