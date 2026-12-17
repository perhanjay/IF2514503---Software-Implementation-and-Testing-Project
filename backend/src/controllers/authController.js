import { register, verifyEmail, resendVerification } from './auth/authRegistrationController.js';
import { login, guestSession } from './auth/authSessionController.js';
import { updateProfile, getMe } from './auth/authProfileController.js';
import { changePassword, forgotPassword, resetPassword } from './auth/authPasswordController.js';
import { getAuthProviders, googleInit, googleCallback, googleExchange } from './auth/authGoogleController.js';

export class AuthController {
  /** Handle account signup and send the email verification link. */
  static async register(req, res) {
    return register(req, res);
  }

  /** Handle account activation from an email verification token. */
  static async verifyEmail(req, res) {
    return verifyEmail(req, res);
  }

  /** Handle requests for a new email verification link. */
  static async resendVerification(req, res) {
    return resendVerification(req, res);
  }

  /** Handle local-password sign-in. */
  static async login(req, res) {
    return login(req, res);
  }

  /** Handle changes to the signed-in user's profile. */
  static async updateProfile(req, res) {
    return updateProfile(req, res);
  }

  /** Handle authenticated password changes. */
  static async changePassword(req, res) {
    return changePassword(req, res);
  }

  /** Handle creation of an isolated guest session. */
  static async guestSession(req, res) {
    return guestSession(req, res);
  }

  /** Handle requests for the current user and token balance. */
  static async getMe(req, res) {
    return getMe(req, res);
  }

  /** Handle requests to start password recovery. */
  static async forgotPassword(req, res) {
    return forgotPassword(req, res);
  }

  /** Handle password recovery with a one-time token. */
  static async resetPassword(req, res) {
    return resetPassword(req, res);
  }

  /** Return the public configuration for the login and signup pages. */
  static getAuthProviders(_req, res) {
    return getAuthProviders(_req, res);
  }

  /** Start the Google OAuth redirect. */
  static async googleInit(_req, res) {
    return googleInit(_req, res);
  }

  /** Handle Google's authorization callback. */
  static async googleCallback(req, res) {
    return googleCallback(req, res);
  }

  /** Exchange the temporary Google handoff code for an app session. */
  static async googleExchange(req, res) {
    return googleExchange(req, res);
  }
}
