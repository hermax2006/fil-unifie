import { findByPathToken } from '../db/repos/endpoints.repo.js';

export async function resolveEndpoint(pathToken: string) {
  return findByPathToken(pathToken);
}
