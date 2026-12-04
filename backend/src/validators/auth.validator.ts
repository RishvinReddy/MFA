import { z } from "zod";

const strongPasswordSchema = z
    .string()
    .min(8)
    .regex(/[A-Z]/, "Must contain uppercase")
    .regex(/[a-z]/, "Must contain lowercase")
    .regex(/[0-9]/, "Must contain number")
    .regex(/[^A-Za-z0-9]/, "Must contain special character");

export const registerSchema = z
    .object({
        email: z.string().email(),
        password: strongPasswordSchema,
        fullName: z.string().optional(),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        behavioralMetrics: z.any().optional(),
        deviceFingerprint: z.string().optional(),
    })
    .superRefine((data: any, ctx) => {
        if ("role" in data || "status" in data || "emailVerified" in data || "mfaEnabled" in data) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Privileged account fields cannot be supplied during public registration",
                path: ["role"],
            });
        }
    });

export const bootstrapAdminSchema = z.object({
    email: z.string().email(),
    password: strongPasswordSchema,
    fullName: z.string().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
});

export const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
    behavioralMetrics: z.any().optional(),
    deviceFingerprint: z.string().optional(),
});
