/**
 * Describe the administrator username/password configuration.
 *
 * Two empty credentials are the intentional open setup. Missing, malformed,
 * or half-configured values fail closed and must never act as a wildcard.
 */
export function getAdminCredentialState(securityConfig) {
    const admin = securityConfig?.auth?.admin;
    const adminUsername = admin?.adminUsername;
    const adminPassword = admin?.adminPassword;
    const usernameIsString = typeof adminUsername === 'string';
    const passwordIsString = typeof adminPassword === 'string';
    const usernameConfigured = usernameIsString && adminUsername.trim() !== '';
    const passwordConfigured = passwordIsString && adminPassword.trim() !== '';

    const adminBlockMalformed = admin === null || typeof admin !== 'object' || Array.isArray(admin);

    return {
        adminUsername,
        adminPassword,
        usernameConfigured,
        passwordConfigured,
        adminConfigured: !adminBlockMalformed && usernameConfigured && passwordConfigured,
        adminMisconfigured: adminBlockMalformed
            || !usernameIsString
            || !passwordIsString
            || usernameConfigured !== passwordConfigured,
    };
}
