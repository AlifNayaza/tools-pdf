/**
 * Security Library - Proteksi terhadap serangan cyber
 * Load script ini SEBELUM script lainnya di semua halaman
 */

class SecurityManager {
    constructor() {
        this.init();
    }

    init() {
        this.setupCSRFProtection();
        this.preventClickjacking();
    }

    // 1. CSRF Protection
    setupCSRFProtection() {
        if (!sessionStorage.getItem('csrf_token')) {
            const token = this.generateToken();
            sessionStorage.setItem('csrf_token', token);
        }
    }

    generateToken() {
        const array = new Uint8Array(32);
        crypto.getRandomValues(array);
        return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    getCSRFToken() {
        return sessionStorage.getItem('csrf_token');
    }

    // 2. Clickjacking Prevention
    preventClickjacking() {
        if (window.self !== window.top) {
            window.top.location = window.self.location;
        }
    }
}

// Initialize Security Manager
const security = new SecurityManager();
window.SecurityManager = security;
