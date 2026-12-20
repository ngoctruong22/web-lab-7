import { InMemoryChatDataProvider } from './providers.js';

/**
 * Deterministic synthetic "flea market" chat in Russian. It stands in for the real export (mock for
 * the data module that is being written separately) and is shaped to exercise the pipeline:
 * ads with and without a price/size, reply threads ("Цена?" -> "3500"), sold marks, reposts, bumps,
 * stickers and service messages.
 */

function mulberry32(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const AUTHORS = [
	['101', 'Иван Петров'], ['102', 'Мария Соколова'], ['103', 'Алексей'], ['104', 'Ольга К.'],
	['105', 'Дмитрий Волков'], ['106', 'Наталья'], ['107', 'Сергей М.'], ['108', 'Екатерина'],
	['109', 'Андрей Орлов'], ['110', 'Татьяна'], ['111', 'Павел'], ['112', 'Анна Смирнова'],
];

// Each item: build(rng) -> { text, price }. `parts` may be omitted at random so that some ads lack a characteristic.
const ITEMS = [
	{
		name: 'bike',
		build: (r, pick) => ({
			lead: `Продам ${pick(r, ['горный велосипед Stels Navigator', 'велосипед Forward', 'городской велосипед Aist', 'велосипед Format'])}`,
			parts: [
				`колёса ${pick(r, ['26', '27.5', '29'])}"`,
				pick(r, ['рама алюминий', 'рама сталь', 'рама 19"']),
				pick(r, ['состояние хорошее', 'состояние отличное, пользовались один сезон', 'есть царапины']),
			],
			price: [4500, 14000],
		}),
	},
	{
		name: 'stroller',
		build: (r, pick) => ({
			lead: `Продаю детскую коляску-трансформер ${pick(r, ['Tutis', 'Adamex', 'Indigo'])}`,
			parts: [pick(r, ['цвет серый', 'цвет синий', 'цвет бежевый']), 'в комплекте дождевик и москитная сетка', pick(r, ['после одного ребёнка', 'почти новая'])],
			price: [5000, 12000],
		}),
	},
	{
		name: 'phone',
		build: (r, pick) => ({
			lead: `Продам iPhone ${pick(r, ['11', '12', 'XR', '13'])}`,
			parts: [pick(r, ['64 ГБ', '128 ГБ', '256 ГБ']), pick(r, ['АКБ 87%', 'АКБ 92%', 'АКБ 100%, менялся']), pick(r, ['комплект есть', 'без коробки', 'коробка и чек'])],
			price: [18000, 52000],
		}),
	},
	{
		name: 'sofa',
		build: (r, pick) => ({
			lead: `Отдам диван ${pick(r, ['угловой', 'прямой', 'еврокнижка'])}`,
			parts: [pick(r, ['серый', 'коричневый', 'бежевый']), pick(r, ['размер 2.2 x 1.5 м', 'размер 2 x 0.9 м']), 'самовывоз'],
			price: [0, 9000],
		}),
	},
	{
		name: 'tires',
		build: (r, pick) => ({
			lead: `Продам зимние шины ${pick(r, ['Nokian Hakkapeliitta', 'Continental IceContact', 'Michelin X-Ice'])}`,
			parts: [pick(r, ['R15 195/65', 'R16 205/55', 'R17 225/45']), '4 шт.', pick(r, ['износ 20%', 'износ 40%', 'почти новые'])],
			price: [8000, 30000],
		}),
	},
	{
		name: 'fridge',
		build: (r, pick) => ({
			lead: `Продам холодильник ${pick(r, ['Indesit', 'Атлант', 'Бирюса'])} двухкамерный`,
			parts: [pick(r, ['высота 167 см', 'высота 185 см']), pick(r, ['работает отлично', 'есть мелкие вмятины']), 'доставка за ваш счёт'],
			price: [6000, 17000],
		}),
	},
	{
		name: 'washer',
		build: (r, pick) => ({
			lead: `Стиральная машина ${pick(r, ['LG', 'Samsung', 'Bosch'])} на ${pick(r, ['5', '6', '7'])} кг`,
			parts: [pick(r, ['загрузка фронтальная', 'узкая, глубина 40 см']), pick(r, ['после ремонта', 'всё работает'])],
			price: [5500, 16000],
		}),
	},
	{
		name: 'jacket',
		build: (r, pick) => ({
			lead: `Продам ${pick(r, ['зимнюю женскую куртку', 'мужской пуховик', 'детский комбинезон'])}`,
			parts: [pick(r, ['размер 46', 'размер 50', 'рост 110']), pick(r, ['надевали пару раз', 'как новая'])],
			price: [1500, 7000],
		}),
	},
	{
		name: 'laptop',
		build: (r, pick) => ({
			lead: `Ноутбук ${pick(r, ['Lenovo IdeaPad', 'ASUS VivoBook', 'HP Pavilion'])}`,
			parts: [pick(r, ['i5', 'i3', 'Ryzen 5']), pick(r, ['8 ГБ ОЗУ', '16 ГБ ОЗУ']), pick(r, ['SSD 256', 'SSD 512']), pick(r, ['экран 15.6"', 'экран 14"'])],
			price: [15000, 45000],
		}),
	},
	{
		name: 'puppies',
		build: (r, pick) => ({
			lead: `Отдам в добрые руки щенков ${pick(r, ['лабрадора', 'дворняжки', 'овчарки'])}`,
			parts: [pick(r, ['2 месяца', '3 месяца']), pick(r, ['приучены к пелёнке', 'привиты'])],
			price: [0, 0],
		}),
	},
	{
		name: 'wood',
		build: (r, pick) => ({
			lead: `Продам ${pick(r, ['доску обрезную 50x150', 'кирпич б/у', 'брус 100x100'])}`,
			parts: [pick(r, ['6 метров', '3 метра', 'около 2 кубов']), pick(r, ['сухая', 'хранилась под навесом'])],
			price: [1800, 9000],
		}),
	},
	{
		name: 'service',
		build: (r, pick) => ({
			lead: pick(r, ['Грузоперевозки на Газели по Вязьме и области', 'Репетитор по математике 5-11 класс', 'Вывоз мусора и старой мебели']),
			parts: [pick(r, ['звоните в любое время', 'работаю без выходных', 'опыт 8 лет'])],
			price: [500, 2500],
		}),
	},
];

const QUESTION_REPLIES = [
	{ q: 'Цена?', needsPrice: true },
	{ q: 'Актуально?', answers: ['Да, актуально', 'Да', 'Ещё в продаже'] },
	{ q: 'Где забрать?', answers: ['Вязьма, ул. Ленина', 'Район ж/д вокзала', 'Могу привезти по городу'] },
	{ q: 'Торг возможен?', answers: ['Немного уступлю', 'Торг уместен при самовывозе', 'Цена окончательная'] },
	{ q: 'Можно фото?', answers: ['Отправил в личку', 'Фото в посте выше'] },
];

function pick(rng, list) {
	return list[Math.floor(rng() * list.length)];
}

function formatPhone(rng) {
	const tail = String(Math.floor(rng() * 90) + 10);
	return `8-900-000-00-${tail}`;
}

export function generateMockMessages({ chatId, count, seed = 7 }) {
	const rng = mulberry32(seed);
	const messages = [];
	let nextId = 1000;
	let time = Date.UTC(2025, 0, 10, 8, 0, 0);
	const ads = [];

	const push = (partial) => {
		const author = partial.author;
		messages.push({
			id: String(nextId++),
			chatId,
			kind: partial.kind ?? 'message',
			date: new Date(time).toISOString(),
			author: { id: author[0], name: author[1] },
			text: partial.text ?? '',
			replyToId: partial.replyToId ?? null,
			attachments: partial.attachments ?? [],
		});
		time += Math.floor(rng() * 6 + 1) * 60_000;
		return messages[messages.length - 1];
	};

	push({ kind: 'service', author: pick(rng, AUTHORS), text: '' });

	while (messages.length < count) {
		const roll = rng();
		if (roll < 0.58) {
			const item = pick(rng, ITEMS);
			const built = item.build(rng, pick);
			const seller = pick(rng, AUTHORS);
			const hasPrice = rng() > 0.25;
			const [low, high] = built.price;
			const price = Math.round((low + rng() * (high - low)) / 100) * 100;
			const shownParts = built.parts.filter(() => rng() > 0.2);
			const lines = [built.lead + (shownParts.length > 0 ? `, ${shownParts.join(', ')}` : '') + '.'];
			if (hasPrice) lines.push(price === 0 ? 'Бесплатно.' : `Цена ${price} руб.`);
			else lines.push('Цена в личку.');
			lines.push(rng() > 0.4 ? `Тел. ${formatPhone(rng)}` : 'Писать в ЛС.');
			const text = lines.join('\n');

			// sometimes the ad is split: a photo first, the text right after it
			if (rng() < 0.12) push({ author: seller, text: '', attachments: [{ type: 'photo', name: 'photo.jpg' }] });
			const ad = push({ author: seller, text });
			ads.push({ ad, seller, hasPrice, price });

			// reply thread
			if (rng() < 0.55) {
				const question = pick(rng, QUESTION_REPLIES);
				const asker = pick(rng, AUTHORS);
				const q = push({ author: asker, text: question.q, replyToId: ad.id });
				if (question.needsPrice) {
					push({ author: seller, text: hasPrice ? (price === 0 ? 'Бесплатно' : String(price)) : 'Напишу в личку', replyToId: q.id });
				} else if (rng() < 0.8) {
					push({ author: seller, text: pick(rng, question.answers), replyToId: q.id });
				}
			}
			if (rng() < 0.18) push({ author: seller, text: 'Продано', replyToId: ad.id });
		} else if (roll < 0.68 && ads.length > 0) {
			// repost of an older ad (same author, same text)
			const old = pick(rng, ads);
			push({ author: old.seller, text: old.ad.text });
		} else if (roll < 0.78) {
			push({ author: pick(rng, AUTHORS), text: pick(rng, ['+', 'Up', '👍', 'Поднимаю', 'ап']) });
		} else if (roll < 0.83) {
			push({ author: pick(rng, AUTHORS), text: '', attachments: [{ type: 'sticker' }] });
		} else if (roll < 0.86) {
			push({ kind: 'service', author: pick(rng, AUTHORS), text: '' });
		} else {
			push({
				author: pick(rng, AUTHORS),
				text: pick(rng, [
					'Куплю детский самокат недорого, Вязьма.',
					'Кто знает хорошего сантехника? Нужно срочно.',
					'Ищу холодильник в рабочем состоянии, до 5000 руб.',
					'Возьму в хорошие руки котёнка, писать в ЛС.',
					'Куплю зимние шины R15, можно б/у.',
				]),
			});
		}
		time += Math.floor(rng() * 400) * 60_000;
	}
	return messages.slice(0, count);
}

export class MockChatDataProvider extends InMemoryChatDataProvider {
	constructor({ chatId = 'vyazma-baraholka', title = 'ВЯЗЬМА БАРАХОЛКА', count = 600, seed = 7 } = {}) {
		super({
			id: 'mock',
			chatId,
			title,
			source: 'mock',
			messages: generateMockMessages({ chatId, count, seed }),
		});
	}
}
