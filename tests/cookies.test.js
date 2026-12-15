const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCookies, sessionIdFromHeaders } = require('../app/auth/cookies');

test('parseCookies should parse cookie header values', () => {
	assert.deepEqual(parseCookies('a=1; sessionId=abc123; theme=dark'), {
		a: '1',
		sessionId: 'abc123',
		theme: 'dark',
	});
});

test('sessionIdFromHeaders should return sessionId cookie value', () => {
	assert.equal(sessionIdFromHeaders({ cookie: 'foo=bar; sessionId=test-session; x=y' }), 'test-session');
});

test('sessionIdFromHeaders should return empty string when missing', () => {
	assert.equal(sessionIdFromHeaders({ cookie: 'foo=bar' }), '');
	assert.equal(sessionIdFromHeaders({}), '');
});

// RFC 6265 does not require a cookie value to be percent-encoded. Another app on the
// same domain (an SSO proxy such as Authelia sets its session cookie for the whole
// domain) can send one with a bare '%'; decodeURIComponent threw on it and the whole
// request failed, so on ~4 in 10 SSO sessions nobody could sign in (GitHub issue #6).
test('parseCookies keeps a value that is not valid percent-encoding as it is', () => {
	assert.deepEqual(parseCookies('authelia_session=a%cZb; sessionId=abc%20123; trailing=abcdef%'), {
		authelia_session: 'a%cZb',
		sessionId: 'abc 123',
		trailing: 'abcdef%',
	});
});

test('sessionIdFromHeaders finds the session next to a malformed cookie', () => {
	assert.equal(sessionIdFromHeaders({ cookie: 'authelia_session=a%cZb; sessionId=test-session' }), 'test-session');
});
