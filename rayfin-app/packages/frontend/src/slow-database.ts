import { message } from '@/review-data';
import { isSessionLost, isStepLost } from '@/session-recovery';

/**
 * What the pages say when the server did not answer a read: the database behind the app answers slowly when the Fabric capacity is busy (Fabric delays
 * every request of an overloaded capacity by 20 s), and nothing is lost by waiting.
 */
export const SLOW_DATABASE = 'The database behind this app is slow to answer, usually because the Fabric capacity is busy. Nothing was lost: wait a minute or two and try again.';

/**
 * A failure that reads like a server or a database that did not answer, as opposed to a request that the server understood and refused, or a session that
 * ended: a read that failed like this is worth asking for again, and is explained with `SLOW_DATABASE`.
 */
export const didNotAnswer = (failure: unknown): boolean => !isSessionLost(failure) && (isStepLost(failure) || /did not answer within|database|stored artifact is incomplete/i.test(message(failure)));
