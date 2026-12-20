import { RouteMeta } from '@analogjs/router';
import { accessGuard } from '../core/auth/access.guard';
import { RagPage } from '../features/rag/rag-page/rag-page';

export const routeMeta = {
	title: 'RAG по переписке - Система Заявок Студентов',
	canActivate: [accessGuard],
} satisfies RouteMeta;

export default RagPage;
