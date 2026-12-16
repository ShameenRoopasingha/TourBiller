const mockSend = jest.fn();

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(() => null),
  },
}));

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));

import { sendPasswordResetEmail } from '@/lib/open-source-mailer';

describe('sendPasswordResetEmail Resend sender', () => {
  const originalResendApiKey = process.env.RESEND_API_KEY;
  const originalEmailFrom = process.env.EMAIL_FROM;

  beforeEach(() => {
    mockSend.mockReset().mockResolvedValue({ data: { id: 'email-1' }, error: null });
    process.env.RESEND_API_KEY = 're_test';
    delete process.env.EMAIL_FROM;
  });

  afterAll(() => {
    if (originalResendApiKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = originalResendApiKey;
    }

    if (originalEmailFrom === undefined) {
      delete process.env.EMAIL_FROM;
    } else {
      process.env.EMAIL_FROM = originalEmailFrom;
    }
  });

  const options = {
    to: 'customer@example.com',
    resetLink: 'https://vigil.app/reset-password?token=token',
  };

  it('uses the verified domain as the default password-reset sender', async () => {
    await sendPasswordResetEmail(options);

    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'VIGIL Tours <noreply@bitgard.tech>' })
    );
  });

  it('preserves the EMAIL_FROM override', async () => {
    process.env.EMAIL_FROM = 'Support <support@bitgard.tech>';

    await sendPasswordResetEmail(options);

    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'Support <support@bitgard.tech>' })
    );
  });
});
