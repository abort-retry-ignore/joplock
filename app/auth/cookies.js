// RFC 6265 does not require a cookie value to be percent-encoded, and other apps on the
// same domain set cookies Joplock does not control (an SSO proxy's session cookie is
// sent to every host under it). A value that is not valid percent-encoding is kept as it
// is: decodeURIComponent throws on it, and one such cookie used to fail every request.
const decodeCookieValue = value => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

const parseCookies = cookieHeader => {
	if (!cookieHeader) return {};

	const output = {};
	for (const part of cookieHeader.split(';')) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const separatorIndex = trimmed.indexOf('=');
		if (separatorIndex < 0) continue;
		const key = trimmed.slice(0, separatorIndex).trim();
		const value = trimmed.slice(separatorIndex + 1).trim();
		if (!key) continue;
		output[key] = decodeCookieValue(value);
	}

	return output;
};

const sessionIdFromHeaders = (headers, cookieName = 'sessionId') => {
	const cookies = parseCookies(headers.cookie || '');
	return cookies[cookieName] || '';
};

module.exports = {
	parseCookies,
	sessionIdFromHeaders,
};
