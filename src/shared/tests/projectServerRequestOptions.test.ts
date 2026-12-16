import { describe, expect, it } from 'vitest';

import { projectServerRequestOptions } from '@/shared/api';

describe('projectServerRequestOptions', () => {
  it('names the server a remote project lives on, so the hub forwards the call there', () => {
    expect(projectServerRequestOptions({ nodeId: 'server-b' })).toEqual({
      headers: { 'X-CloudCLI-Node': 'server-b' },
    });
  });

  it('adds nothing for a project on the hub itself or no project at all', () => {
    expect(projectServerRequestOptions({})).toEqual({});
    expect(projectServerRequestOptions(null)).toEqual({});
    expect(projectServerRequestOptions(undefined)).toEqual({});
  });
});
