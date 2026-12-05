import {
  parseScopeClaim,
  requiredScopes,
  SERVICE_SCOPES,
} from './require-scope.decorator.js';

const { internal, admin } = SERVICE_SCOPES;

describe('requiredScopes', () => {
  it('needs streaming:internal by default', () => {
    expect(
      requiredScopes({ declared: undefined, path: '/internal/v1/assets/x' }),
    ).toEqual([internal]);
  });

  it('needs what the route declares instead', () => {
    expect(
      requiredScopes({
        declared: [admin],
        path: '/internal/v1/assets/x/retry',
      }),
    ).toEqual([admin]);
  });

  it.each([
    '/internal/v1/admin',
    '/internal/v1/admin/events/replay',
    '/internal/v2/admin/anything',
  ])('needs streaming:admin (not internal) on %s', (path) => {
    expect(requiredScopes({ declared: undefined, path })).toEqual([admin]);
    expect(requiredScopes({ declared: [internal], path })).toEqual([admin]);
  });

  it.each(['/internal/v1/administrators', '/internal/v1/assets/admin'])(
    'does not treat %s as an admin path',
    (path) => {
      expect(requiredScopes({ declared: undefined, path })).toEqual([internal]);
    },
  );
});

describe('parseScopeClaim', () => {
  it.each([
    ['streaming:internal', ['streaming:internal']],
    [
      'streaming:internal  streaming:admin',
      ['streaming:internal', 'streaming:admin'],
    ],
    ['', []],
    [undefined, []],
    [['streaming:admin'], []],
    [42, []],
  ])('reads %j as %j', (claim, scopes) => {
    expect(parseScopeClaim(claim)).toEqual(scopes);
  });
});
