/**
 * Print the operator login URL (`yarn login-url`). Reads (or creates) the key
 * in $SPINFLIP_HOME/operator.key. Treat the output like a password.
 */
import { getConfig } from '../lib/config'
import { ensureOperatorKey, loginUrl } from '../lib/operator-auth'

console.log(loginUrl(getConfig().baseUrl, ensureOperatorKey()))
