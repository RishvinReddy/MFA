import { Request, Response } from 'express';
import { verifyPreRegOtp } from '../../src/controllers/mfa.controller';
import { EmailOtpService } from '../../src/services/emailOtp.service';
import { AppError } from '../../src/middleware';

jest.mock('../../src/services/emailOtp.service');

describe('MFA Controller - Pre-Registration Email OTP Hardening', () => {
    let mockReq: Partial<Request>;
    let mockRes: Partial<Response>;
    let statusMock: jest.Mock;
    let jsonMock: jest.Mock;

    beforeEach(() => {
        jsonMock = jest.fn();
        statusMock = jest.fn().mockReturnValue({ json: jsonMock });
        mockReq = {
            body: { email: 'test@example.com', code: '123456' },
            ip: '127.0.0.1',
        };
        mockRes = {
            status: statusMock as any,
            json: jsonMock as any,
        };
        jest.clearAllMocks();
    });

    it('returns 429 when EmailOtpService.verifyOtp rejects due to too many attempts', async () => {
        (EmailOtpService.verifyOtp as jest.Mock).mockRejectedValue(
            new AppError(429, 'Too many failed attempts. Request a new code.')
        );

        await verifyPreRegOtp(mockReq as Request, mockRes as Response);

        expect(EmailOtpService.verifyOtp).toHaveBeenCalledWith({
            purpose: 'PRE_REG',
            email: 'test@example.com',
            code: '123456',
            ipAddress: '127.0.0.1',
        });
        expect(statusMock).toHaveBeenCalledWith(429);
        expect(jsonMock).toHaveBeenCalledWith({
            success: false,
            message: 'Too many failed attempts. Request a new code.',
        });
    });

    it('returns 400 when EmailOtpService.verifyOtp rejects an invalid code', async () => {
        (EmailOtpService.verifyOtp as jest.Mock).mockRejectedValue(
            new AppError(400, 'Invalid verification code')
        );

        await verifyPreRegOtp(mockReq as Request, mockRes as Response);

        expect(statusMock).toHaveBeenCalledWith(400);
        expect(jsonMock).toHaveBeenCalledWith({ success: false, message: 'Invalid verification code' });
    });

    it('returns 500 on unexpected verification service failure', async () => {
        (EmailOtpService.verifyOtp as jest.Mock).mockRejectedValue(new Error('DB connection error'));

        await verifyPreRegOtp(mockReq as Request, mockRes as Response);

        expect(statusMock).toHaveBeenCalledWith(500);
        expect(jsonMock).toHaveBeenCalledWith({ success: false, message: 'DB connection error' });
    });

    it('returns success when EmailOtpService.verifyOtp succeeds', async () => {
        (EmailOtpService.verifyOtp as jest.Mock).mockResolvedValue(undefined);

        await verifyPreRegOtp(mockReq as Request, mockRes as Response);

        expect(jsonMock).toHaveBeenCalledWith({ success: true, message: 'Email verified successfully' });
    });
});
