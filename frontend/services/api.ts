
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

const BASE_URL = "http://localhost:8080";
let inMemoryCsrfToken: string | null = null;

function getCookieValue(name: string): string | null {
    if (typeof document === 'undefined') return null;
    const parts = document.cookie.split(';');
    for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        if (part.slice(0, idx).trim() === name) {
            try {
                return decodeURIComponent(part.slice(idx + 1).trim());
            } catch {
                return part.slice(idx + 1).trim();
            }
        }
    }
    return null;
}

export function getCsrfToken(): string | null {
    return getCookieValue('bs_csrf') || inMemoryCsrfToken;
}

function captureCsrfFromResult(result: any) {
    if (result && typeof result.csrfToken === 'string' && result.csrfToken) {
        inMemoryCsrfToken = result.csrfToken;
    }
}

export const api = {
    async login(data: any) {
        // Map 'username' to 'email' if needed
        const payload = {
            ...data,
            email: data.username || data.email
        };

        const res = await fetch(`${BASE_URL}/api/auth/login`, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                "x-client-type": "WEB"
            },
            body: JSON.stringify(payload)
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Login failed");
        }

        return result;
    },

    async faceLogin(formData: FormData) {
        const res = await fetch(`${BASE_URL}/api/auth/face-login`, {
            method: "POST",
            body: formData
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Face Login failed");
        }

        return result;
    },

    async register(data: any) {
        // Map 'username' to 'email' if needed
        const payload = {
            ...data,
            email: data.username || data.email
        };

        const res = await fetch(`${BASE_URL}/api/auth/register`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload)
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Registration failed");
        }

        return result;
    },

    async registerBiometric(formData: FormData, enrollmentToken?: string, sessionId?: string) {
        const headers: any = {};
        if (enrollmentToken) {
            headers["x-enrollment-token"] = enrollmentToken;
        } else if (sessionId) {
            headers["x-session-id"] = sessionId;
        } else {
            const token = sessionStorage.getItem('accessToken');
            if (token) headers["Authorization"] = `Bearer ${token}`;
        }

        const res = await fetch(`${BASE_URL}/api/biometric/register`, {
            method: "POST",
            headers,
            body: formData
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Biometric Registration failed");
        }

        return result;
    },

    async verifyBiometric(formData: FormData, sessionId?: string) {
        const headers: any = {};
        if (sessionId) {
            headers["x-session-id"] = sessionId;
        } else {
            const token = sessionStorage.getItem('accessToken');
            if (token) headers["Authorization"] = `Bearer ${token}`;
        }

        const res = await fetch(`${BASE_URL}/api/biometric/verify`, {
            method: "POST",
            headers,
            body: formData
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Biometric Verification failed");
        }

        return result;
    },

    async getBiometricStats() {
        const res = await fetch(`${BASE_URL}/api/biometric/stats`, {
            headers: { 'Authorization': `Bearer ${sessionStorage.getItem('accessToken')}` }
        });
        return await res.json();
    },

    async getMe() {
        const token = sessionStorage.getItem('accessToken');
        const res = await fetch(`${BASE_URL}/api/auth/me`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch user");
        return result.user;
    },

    setToken(token: string) {
        sessionStorage.setItem('accessToken', token);
    },

    async refresh() {
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "x-client-type": "WEB",
        };
        const csrfToken = getCsrfToken();
        if (csrfToken) {
            headers["x-csrf-token"] = csrfToken;
        }

        const res = await fetch(`${BASE_URL}/api/auth/refresh`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({})
        });

        const result = await res.json();

        if (!res.ok) {
            throw new Error(result?.error?.message || result?.message || "Refresh failed");
        }

        captureCsrfFromResult(result);
        if (result.accessToken) {
            sessionStorage.setItem('accessToken', result.accessToken);
        }

        return result;
    },
    async verifyMfa(token: string, enrollmentToken?: string) {
        const headers: any = { "Content-Type": "application/json" };
        if (enrollmentToken) {
            headers["x-enrollment-token"] = enrollmentToken;
        } else {
            const accessToken = sessionStorage.getItem("accessToken");
            if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;
        }
        const res = await fetch(`${BASE_URL}/api/mfa/totp/verify`, {
            method: "POST",
            headers,
            body: JSON.stringify({ token })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "MFA Verification Failed");
        return result;
    },
    async verifyLoginTotp(userId: string, token: string, sessionId: string) {
        const res = await fetch(`${BASE_URL}/api/mfa/totp/verify-login`, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                "x-session-id": sessionId,
                "x-client-type": "WEB"
            },
            body: JSON.stringify({ userId, token })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "MFA Login Verification Failed");
        captureCsrfFromResult(result);
        return result;
    },
    async getSessionStatus(sessionId: string) {
        const res = await fetch(`${BASE_URL}/api/auth/session-status`, {
            method: "GET",
            headers: {
                "x-session-id": sessionId
            }
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch session status");
        return result;
    },
    async generateChallenge(mode: 'REGISTRATION' | 'LOGIN' = 'LOGIN', type: 'FACE' | 'VOICE' = 'FACE') {
        const token = sessionStorage.getItem("accessToken");
        const sessionId = sessionStorage.getItem("sessionId");
        const headers: any = {};
        if (token) headers["Authorization"] = `Bearer ${token}`;
        if (sessionId) headers["x-session-id"] = sessionId;
        
        if (mode === 'REGISTRATION') {
            const enrollmentToken = sessionStorage.getItem("enrollmentToken");
            if (enrollmentToken) headers["x-enrollment-token"] = enrollmentToken;
        }

        const res = await fetch(`${BASE_URL}/api/auth/generate-challenge?type=${type}`, {
            method: "POST",
            headers
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to generate challenge");
        return result;
    },
    async sendEmailOtp(userId?: string, sessionId?: string) {
        const sid = sessionId || sessionStorage.getItem("sessionId") || "";
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (sid) headers["x-session-id"] = sid;
        const res = await fetch(`${BASE_URL}/api/mfa/send-email-code`, {
            method: "POST",
            headers,
            body: JSON.stringify(userId ? { userId } : {})
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to send email OTP");
        return result;
    },
    async verifyEmailRegistration(userId: string, token: string, sessionId?: string) {
        const sid = sessionId || sessionStorage.getItem("sessionId") || "";
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (sid) headers["x-session-id"] = sid;
        const res = await fetch(`${BASE_URL}/api/mfa/verify-email`, {
            method: "POST",
            headers,
            body: JSON.stringify({ userId, token })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Email Verification Failed");
        return result;
    },
    async sendPreRegOtp(email: string) {
        const res = await fetch(`${BASE_URL}/api/mfa/email/send-pre-reg`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to send verification email");
        return result;
    },
    async verifyPreRegOtp(email: string, code: string) {
        const res = await fetch(`${BASE_URL}/api/mfa/email/verify-pre-reg`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, code })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Verification Failed");
        return result;
    },

    async setupMfa(enrollmentToken?: string) {
        const headers: any = { "Content-Type": "application/json" };
        if (enrollmentToken) {
            headers["x-enrollment-token"] = enrollmentToken;
        } else {
            const accessToken = sessionStorage.getItem("accessToken");
            if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;
        }
        const res = await fetch(`${BASE_URL}/api/mfa/totp/setup`, {
            method: "POST",
            headers
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "MFA Setup Failed");
        return result;
    },

    async getEnrollmentStatus(enrollmentToken?: string) {
        const headers: any = { "Content-Type": "application/json" };
        if (enrollmentToken) {
            headers["x-enrollment-token"] = enrollmentToken;
        } else {
            const accessToken = sessionStorage.getItem("accessToken");
            if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;
        }
        const res = await fetch(`${BASE_URL}/api/auth/enrollment-status`, {
            method: "GET",
            headers
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to retrieve enrollment status");
        return result;
    },

    admin: {
        async getStats() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/stats`, {
                method: "POST", // API route defines this as POST in admin.routes.ts line 13
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch stats");
            return result; // return full result as dashboard expects res.success
        },
        async createUser(data: any) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/users`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${token}`
                },
                body: JSON.stringify(data)
            });
            const result = await res.json();
            return result;
        },
        async getUsers() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/users`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch users");
            return result.data;
        },
        async getSessions() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/sessions`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch sessions");
            return result.data;
        },
        async getAuditLogs() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/audit`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch logs");
            return result.data;
        },
        async disableUser(id: string, isActive: boolean) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/user/${id}/disable`, {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${token}`
                },
                body: JSON.stringify({ isActive })
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to update user status");
            return result;
        },
        async forceLogout(id: string) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/admin/user/${id}/force-logout`, {
                method: "POST",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to force logout");
            return result;
        }
    },

    webauthn: {
        async getRegistrationOptions(enrollmentToken?: string) {
            const headers: Record<string, string> = {};
            if (enrollmentToken) {
                headers["x-enrollment-token"] = enrollmentToken;
            } else {
                const token = sessionStorage.getItem('accessToken');
                if (token) headers["Authorization"] = `Bearer ${token}`;
            }
            const res = await fetch(`${BASE_URL}/api/webauthn/register/options`, {
                method: "POST",
                headers
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.error?.message || errData.error || errData.message || "Failed to get registration options");
            }
            return res.json();
        },
        async verifyRegistration(data: any, enrollmentToken?: string) {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (enrollmentToken) {
                headers["x-enrollment-token"] = enrollmentToken;
            } else {
                const token = sessionStorage.getItem('accessToken');
                if (token) headers["Authorization"] = `Bearer ${token}`;
            }
            const payload = data.response
                ? { response: data.response, deviceName: data.deviceName }
                : { response: data };

            const res = await fetch(`${BASE_URL}/api/webauthn/register/verify`, {
                method: "POST",
                headers,
                body: JSON.stringify(payload)
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.error?.message || errData.error || errData.message || "Failed to verify registration");
            }
            return res.json();
        },
        async getAuthOptions(payload: { email?: string, userId?: string }, sessionId?: string) {
            const sid = sessionId || sessionStorage.getItem('sessionId') || '';
            const res = await fetch(`${BASE_URL}/api/webauthn/authenticate/options`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(sid ? { "x-session-id": sid } : {})
                },
                body: JSON.stringify(payload)
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.error?.message || errData.error || errData.message || "Failed to get auth options");
            }
            return res.json();
        },
        async verifyAuth(userId: string, response: any, sessionId?: string) {
            const sid = sessionId || sessionStorage.getItem('sessionId') || '';
            const res = await fetch(`${BASE_URL}/api/webauthn/authenticate/verify`, {
                method: "POST",
                credentials: "include",
                headers: {
                    "Content-Type": "application/json",
                    "x-client-type": "WEB",
                    ...(sid ? { "x-session-id": sid } : {})
                },
                body: JSON.stringify({ userId, response })
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.error?.message || errData.error || errData.message || "Failed to verify authentication");
            }
            const result = await res.json();
            captureCsrfFromResult(result);
            return result;
        },
        async listCredentials() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/webauthn/credentials`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to list credentials");
            return result.credentials || [];
        },
        async revokeCredential(credentialId: string) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/webauthn/credentials/${encodeURIComponent(credentialId)}`, {
                method: "DELETE",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to revoke passkey");
            return result;
        }
    },

    sessions: {
        async list() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/auth/sessions`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to load sessions");
            return result;
        },
        async revoke(sessionId: string) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
                method: "DELETE",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to revoke session");
            return result;
        },
        async revokeOthers() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/auth/sessions/revoke-others`, {
                method: "POST",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to revoke other sessions");
            return result;
        },
        async logoutAll() {
            const token = sessionStorage.getItem('accessToken');
            const csrfToken = getCsrfToken();
            const res = await fetch(`${BASE_URL}/api/auth/logout-all`, {
                method: "POST",
                credentials: "include",
                headers: {
                    "Authorization": `Bearer ${token}`,
                    ...(csrfToken ? { "x-csrf-token": csrfToken } : {})
                }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to log out all sessions");
            inMemoryCsrfToken = null;
            return result;
        },
        async listDevices() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/auth/devices`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to load devices");
            return result;
        },
        async revokeDevice(deviceId: string) {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/auth/devices/${encodeURIComponent(deviceId)}`, {
                method: "DELETE",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to revoke device");
            return result;
        }
    },

    recovery: {
        async generateCodes(enrollmentToken?: string) {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (enrollmentToken) {
                headers["x-enrollment-token"] = enrollmentToken;
            } else {
                const token = sessionStorage.getItem('accessToken');
                if (token) headers["Authorization"] = `Bearer ${token}`;
            }
            const res = await fetch(`${BASE_URL}/api/mfa/recovery/generate`, {
                method: "POST",
                headers
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to generate recovery codes");
            return result;
        },
        async getStatus() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/mfa/recovery/status`, {
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to load recovery status");
            return result;
        },
        async verifyCode(code: string, sessionId?: string) {
            const sid = sessionId || sessionStorage.getItem('sessionId') || '';
            const res = await fetch(`${BASE_URL}/api/mfa/recovery/verify`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(sid ? { "x-session-id": sid } : {})
                },
                body: JSON.stringify({ code })
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Recovery verification failed");
            return result;
        }
    },

    biometric: {
        async getConsent(enrollmentToken?: string) {
            const headers: Record<string, string> = {};
            if (enrollmentToken) {
                headers["x-enrollment-token"] = enrollmentToken;
            } else {
                const token = sessionStorage.getItem('accessToken');
                if (token) headers["Authorization"] = `Bearer ${token}`;
            }
            const res = await fetch(`${BASE_URL}/api/biometric/consent`, { headers });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to fetch consent settings");
            return result.consent;
        },
        async updateConsent(
            patch: { faceConsent?: boolean; voiceConsent?: boolean; behavioralConsent?: boolean; continuousCameraConsent?: boolean; withdrawAll?: boolean },
            enrollmentToken?: string
        ) {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (enrollmentToken) {
                headers["x-enrollment-token"] = enrollmentToken;
            } else {
                const token = sessionStorage.getItem('accessToken');
                if (token) headers["Authorization"] = `Bearer ${token}`;
            }
            const res = await fetch(`${BASE_URL}/api/biometric/consent`, {
                method: "PUT",
                headers,
                body: JSON.stringify(patch)
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to update consent settings");
            return result.consent;
        },
        async revokeProfile() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/biometric/revoke`, {
                method: "POST",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to revoke biometrics");
            return result;
        },
        async deleteProfile() {
            const token = sessionStorage.getItem('accessToken');
            const res = await fetch(`${BASE_URL}/api/biometric/profile`, {
                method: "DELETE",
                headers: { "Authorization": `Bearer ${token}` }
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result?.error?.message || result?.message || "Failed to delete biometric data");
            return result;
        }
    },

    native: {
        isNativeHost(): boolean {
            return typeof (window as any).bioShieldNative !== 'undefined' || typeof (window as any).chrome?.webview !== 'undefined';
        },

        async invokeWindowsHello(payload: { email?: string, userId?: string, reason?: string } = {}): Promise<any> {
            if (this.isNativeHost()) {
                if ((window as any).bioShieldNative?.invokeWindowsHello) {
                    return await (window as any).bioShieldNative.invokeWindowsHello(payload);
                }
                if ((window as any).chrome?.webview) {
                    return new Promise((resolve, reject) => {
                        const messageId = `wh_auth_${Date.now()}`;
                        const handler = (event: MessageEvent) => {
                            if (event.data?.id === messageId) {
                                window.removeEventListener('message', handler);
                                if (event.data.success) resolve(event.data.result);
                                else reject(new Error(event.data.error || "Native Windows Hello failed"));
                            }
                        };
                        window.addEventListener('message', handler);
                        (window as any).chrome.webview.postMessage({ type: 'INVOKE_WINDOWS_HELLO', id: messageId, payload });
                    });
                }
            }

            // Fallback for Web/Dev server: delegate to platform authenticator via browser WebAuthn API
            try {
                const optionsResp = await api.webauthn.getAuthOptions(payload);
                const authResponse = await startAuthentication(optionsResp.options);
                const verifyResp = await api.webauthn.verifyAuth(optionsResp.userId || payload.userId || 'local-user', authResponse);
                return verifyResp;
            } catch (error: any) {
                console.warn("WebAuthn platform ceremony failed or cancelled:", error);
                throw error;
            }
        },

        async registerWindowsHello(payload: { userId?: string } = {}): Promise<any> {
            if (this.isNativeHost()) {
                if ((window as any).bioShieldNative?.registerWindowsHello) {
                    return await (window as any).bioShieldNative.registerWindowsHello(payload);
                }
            }
            const optionsResp = await api.webauthn.getRegistrationOptions();
            const authResponse = await startRegistration(optionsResp);
            const verifyResp = await api.webauthn.verifyRegistration({ response: authResponse });
            return verifyResp;
        },

        async getSystemDiagnostics(): Promise<any> {
            if (this.isNativeHost() && (window as any).bioShieldNative?.getSystemDiagnostics) {
                return await (window as any).bioShieldNative.getSystemDiagnostics();
            }
            const token = sessionStorage.getItem('accessToken');
            const sessionId = sessionStorage.getItem('sessionId');
            const headers: Record<string, string> = {};
            if (token) headers['Authorization'] = `Bearer ${token}`;
            if (sessionId) headers['x-session-id'] = sessionId;
            const res = await fetch(`${BASE_URL}/api/system-boot`, { headers });
            if (!res.ok) {
                throw new Error(`System diagnostics unavailable (HTTP ${res.status})`);
            }
            return await res.json();
        },

        async getSystemPersistence(): Promise<any> {
            if (this.isNativeHost() && (window as any).bioShieldNative?.getSystemPersistence) {
                return await (window as any).bioShieldNative.getSystemPersistence();
            }
            const token = sessionStorage.getItem('accessToken');
            const sessionId = sessionStorage.getItem('sessionId');
            const headers: Record<string, string> = {};
            if (token) headers['Authorization'] = `Bearer ${token}`;
            if (sessionId) headers['x-session-id'] = sessionId;
            const res = await fetch(`${BASE_URL}/api/system-persistence`, { headers });
            if (!res.ok) {
                return [];
            }
            const data = await res.json();
            return data.findings || [];
        },

    }
};
