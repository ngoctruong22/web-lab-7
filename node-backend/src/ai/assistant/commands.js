/**
 * Slash commands of the chat. Both "/name" and "\name" work (the second is what some keyboards and the
 * spec of this lab call it). Commands are handled on the server, so they obey the same token check
 * as everything else.
 *
 * persist: whether the exchange goes into the conversation history (and so into the next prompt).
 * Ordinary question/answer commands persist; playground and service commands do not.
 */
export const COMMANDS = Object.freeze([
	{ name: 'theme', usage: '/theme <описание|off>', description: 'Наложить анимированный эффект поверх всего экрана (off — убрать)', persist: false, needsArgs: true },
	{ name: 'idiot', usage: '/idiot <описание>', description: 'Playground: нарисовать и оживить сцену (шаблон или схема), без памяти диалога', persist: false, needsArgs: true },
	{ name: 'templates', usage: '/templates', description: 'Список готовых шаблонов playground', persist: false },
	{ name: 'rag', usage: '/rag <вопрос>', description: 'Ответ строго по переписке Telegram-чата, с источниками', persist: true, needsArgs: true },
	{ name: 'students', usage: '/students <вопрос>', description: 'Вопрос про студентов: ассистент сам вызовет нужные запросы к данным', persist: true, needsArgs: true },
	{ name: 'stats', usage: '/stats [group|dorm|foreigner|year]', description: 'Статистика по студентам (без LLM)', persist: true },
	{ name: 'find', usage: '/find <текст>', description: 'Поиск студента по имени, группе, комнате (без LLM)', persist: true, needsArgs: true },
	{ name: 'index', usage: '/index [status|start|rebuild]', description: 'Индексация переписки (запуск — только ADMIN)', persist: false },
	{ name: 'status', usage: '/status', description: 'Состояние модели, индекса и вашей сессии', persist: false },
	{ name: 'clear', usage: '/clear', description: 'Очистить текущий диалог', persist: false },
	{ name: 'cli', usage: '/cli <команда>', description: 'Выполнить команду агента без модели: help, find <слова>, students count, appearance theme dark...', persist: false, needsArgs: true },
	{ name: 'help', usage: '/help', description: 'Список команд', persist: false },
]);

const BY_NAME = new Map(COMMANDS.map((command) => [command.name, command]));

/** @returns {null | {name: string, args: string, command: object|undefined}} null when the text is not a command */
export function parseSlashCommand(text) {
	const match = /^\s*[/\\]([a-zA-Z][a-zA-Z-]{0,19})(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return null;
	const name = match[1].toLowerCase();
	return { name, args: (match[2] ?? '').trim(), command: BY_NAME.get(name) };
}

export function helpText() {
	const lines = COMMANDS.map((command) => `${command.usage}\n    ${command.description}`);
	return `Команды (можно писать и через \\):\n\n${lines.join('\n')}\n\nОбычное сообщение — вопрос ассистенту: он помнит диалог и может сам обращаться к данным о студентах и к переписке.`;
}
