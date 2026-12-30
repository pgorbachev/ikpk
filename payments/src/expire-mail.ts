import { join } from 'node:path';
import { removeExpired } from './mail-expiry.js';
const root = process.env.PAYMENT_DATA_DIR;
if (!root) throw Error('PAYMENT_DATA_DIR is required');
removeExpired(join(root, 'confirmation-queue'), Date.now());
