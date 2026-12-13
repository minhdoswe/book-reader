import { json, withAuth } from '../../../lib/api.js';
import { books } from '../../../lib/db.js';

export const GET = withAuth(async () => json(await books.list()));
