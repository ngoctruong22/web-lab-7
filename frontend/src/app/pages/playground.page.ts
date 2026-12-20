import { RouteMeta } from '@analogjs/router';
import { accessGuard } from '../core/auth/access.guard';
import { PlaygroundPage } from '../features/playground/playground-page/playground-page';

export const routeMeta = {
	title: 'Playground - Система Заявок Студентов',
	canActivate: [accessGuard],
} satisfies RouteMeta;

export default PlaygroundPage;
