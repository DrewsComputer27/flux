import { createMiddleware } from 'hono/factory';
import { timingSafeEqual } from 'crypto';
import { validateApiKey, hasApiKeys, getProject, getProjects } from '@flux/shared';
import type { ApiKey, KeyScope } from '@flux/shared';
import { isTrustedPeer } from './trusted-proxy.js';

// Read env var dynamically to support testing
const getEnvKey = () => process.env.FLUX_API_KEY;

// Authentik usernames allowed to manage keys/projects/webhooks via forward_auth. Empty = no admins.
const ADMIN_USERS = new Set((process.env.FLUX_ADMIN_USERS ?? '').split(',').map(s => s.trim()).filter(Boolean));

// Auth context attached to requests
export type AuthContext = {
  keyType: 'server' | 'project' | 'env' | 'forward_auth' | 'anonymous';
  projectIds?: string[];  // For project-scoped keys
  apiKey?: ApiKey;        // The validated key record
  username?: string;      // For forward_auth: username from Authentik header
  trustedProxy?: boolean; // True when forward_auth headers came from a trusted proxy peer
};

// Timing-safe string comparison
function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) {
    timingSafeEqual(Buffer.from(a), Buffer.from(a));
    return false;
  }
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * Auth middleware for Flux server.
 *
 * Access levels:
 * - FLUX_API_KEY env var: Full access (backwards compat)
 * - Stored server keys: Full access
 * - Stored project keys: Access to specific projects
 * - Anonymous: Read public projects only
 *
 * Dev mode (no keys configured): All access allowed
 */
export const authMiddleware = createMiddleware<{ Variables: { auth: AuthContext } }>(async (c, next) => {
  const hasStoredKeys = hasApiKeys();
  const envKey = getEnvKey();

  // Dev mode: no keys configured at all
  if (!hasStoredKeys && !envKey) {
    c.set('auth', { keyType: 'anonymous' });
    return next();
  }

  // Authentik forward_auth headers are only honoured from a trusted proxy peer
  // (e.g. Caddy after forward_auth). A trusted proxy's identity wins over a
  // Bearer token, since the token may be a stale/shared browser credential.
  const trusted = await isTrustedPeer(c);
  const authentikUsername = trusted ? c.req.header('X-Authentik-Username') : undefined;
  if (authentikUsername) {
    c.set('auth', { keyType: 'forward_auth', username: authentikUsername, trustedProxy: true });
    return next();
  }

  const authHeader = c.req.header('Authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  // No token provided and no trusted forward_auth identity
  if (!token) {
    // GET/HEAD allowed for public projects (handled in route)
    if (c.req.method === 'GET' || c.req.method === 'HEAD') {
      c.set('auth', { keyType: 'anonymous' });
      return next();
    }
    return c.json({ error: 'Unauthorized' }, 401);
  }

  // Check env key first (backwards compat)
  if (envKey && safeCompare(token, envKey)) {
    c.set('auth', { keyType: 'env' });
    return next();
  }

  // Check stored keys
  const apiKey = validateApiKey(token);
  if (apiKey) {
    if (apiKey.scope.type === 'server') {
      c.set('auth', { keyType: 'server', apiKey });
    } else {
      c.set('auth', {
        keyType: 'project',
        projectIds: apiKey.scope.project_ids,
        apiKey
      });
    }
    return next();
  }

  return c.json({ error: 'Unauthorized' }, 401);
});

/**
 * Check if the current auth context allows write access to a project
 */
export function canWriteProject(auth: AuthContext, projectId: string): boolean {
  if (!isAuthRequired()) return true;
  if (auth.keyType === 'env' || auth.keyType === 'server') return true;
  // Browser (forward_auth) users need admin rights; non-admins get no write
  if (auth.keyType === 'forward_auth') return isAdminUser(auth);
  if (auth.keyType === 'project' && auth.projectIds) {
    return auth.projectIds.includes(projectId);
  }
  return false;
}

/**
 * Check if the current auth context allows read access to a project
 * Public projects can be read by anyone, private requires key access
 */
export function canReadProject(auth: AuthContext, projectId: string): boolean {
  // Server/env can read anything
  if (auth.keyType === 'env' || auth.keyType === 'server') return true;

  // Browser (forward_auth) users need admin rights; non-admins get no read, even for public projects
  if (auth.keyType === 'forward_auth') return isAdminUser(auth);

  // Project keys can read their projects
  if (auth.keyType === 'project' && auth.projectIds) {
    if (auth.projectIds.includes(projectId)) return true;
  }

  // Anyone can read public projects (but not non-existent ones)
  const project = getProject(projectId);
  if (!project) return false;
  return project.visibility !== 'private';
}

/**
 * Filter projects list based on auth context
 * Hides private projects from anonymous users
 */
export function filterProjects(auth: AuthContext): ReturnType<typeof getProjects> {
  const projects = getProjects();

  // Server/env keys see everything
  if (auth.keyType === 'env' || auth.keyType === 'server') return projects;

  // Browser (forward_auth): admins see everything, non-admins see nothing
  if (auth.keyType === 'forward_auth') return isAdminUser(auth) ? projects : [];

  // Project keys see their projects + public projects
  if (auth.keyType === 'project' && auth.projectIds) {
    return projects.filter(p =>
      auth.projectIds!.includes(p.id) || p.visibility !== 'private'
    );
  }

  // Anonymous sees only public projects
  return projects.filter(p => p.visibility !== 'private');
}

/**
 * Check if auth is required (any keys configured)
 */
export function isAuthRequired(): boolean {
  return !!getEnvKey() || hasApiKeys();
}

/**
 * Check if the current auth context is a trusted Authentik admin
 * (forward_auth, from a trusted proxy, username listed in FLUX_ADMIN_USERS)
 */
export function isAdminUser(auth: AuthContext): boolean {
  return auth.keyType === 'forward_auth' && auth.trustedProxy === true && !!auth.username && ADMIN_USERS.has(auth.username);
}

/**
 * Check if auth context has server-level access
 * In dev mode (no auth configured), always returns true
 */
export function hasServerAccess(auth: AuthContext): boolean {
  if (!isAuthRequired()) return true;
  return auth.keyType === 'env' || auth.keyType === 'server' || isAdminUser(auth);
}

/**
 * Middleware that requires server-level access
 * Use: app.post('/route', requireServerAccess, handler)
 */
export const requireServerAccess = createMiddleware<{ Variables: { auth: AuthContext } }>(async (c, next) => {
  const auth = c.get('auth');
  if (!hasServerAccess(auth)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
});
