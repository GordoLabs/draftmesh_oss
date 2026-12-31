# Sending email with Amazon SES

DraftMesh sends email through any SMTP server, and Amazon Simple Email Service (SES) is one. This page is for whoever
deploys the server: what to set up in AWS, and what to enter afterwards.
[configuration.md](configuration.md#email) describes the settings themselves.

Everything in SES belongs to one AWS region. Choose it first, and stay in it for all the steps.

## 1. Verify your domain

On the [identities page](https://console.aws.amazon.com/ses/home#/identities), create an identity for your domain, or for a
name under it such as `mail.example.com`. SES shows three CNAME records (DKIM). Add them where your DNS is managed; behind
Cloudflare, as **DNS only**. The identity is verified once SES has seen them.

You can then send from any address at that name. An identity for `mail.example.com` does not cover `docs@example.com`.

## 2. Create SMTP credentials

On the [SMTP settings page](https://console.aws.amazon.com/ses/home#/smtp), choose **Create SMTP credentials**. AWS makes an IAM
user for them and shows the password once.

- **An AWS access key is not enough.** The SMTP user name is an access key ID, but the password is derived from the secret key,
  for one region.
- **The IAM user needs `ses:SendRawEmail`.** The page above allows it. A user that may only call `ses:SendEmail` can't send over
  SMTP.
- Make credentials for each server, so that you can replace those of one without stopping the others.

## 3. Ask for production access

A new account is in the [SES sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html): it sends only
to addresses you have verified, 200 emails a day. Ask for production access on the
[account page](https://console.aws.amazon.com/ses/home#/account), for transactional email. AWS gives a first answer within 96
hours. Until then, people who ask for a new password get no email.

## 4. Enter the settings

With the [GordoLabs Deployer](https://github.com/GordoLabs/gordolabs-deployer), choose **Amazon SES** under **Email** in the
sign-in step, and enter the region, the credentials and the address to send from.

Without it, set these on the server, with your region in the host:

```sh
DRAFTMESH_EMAIL_HOST=email-smtp.us-east-1.amazonaws.com
DRAFTMESH_EMAIL_PORT=2587
DRAFTMESH_EMAIL_USERNAME=<SMTP user name>
DRAFTMESH_EMAIL_PASSWORD=<SMTP password>
DRAFTMESH_EMAIL_FROM='Docs <docs@example.com>'
```

SES takes the same connection on 587 and 2587. Some clouds block 587, so 2587 is the safer choice.

## 5. Try it

When DraftMesh starts, it signs in to SES and logs `Email is set up but does not work yet` with the reason if that fails. Then
choose **Forgot your password?** on the sign-in page and ask for a link to your own address. If none arrives, look at the
server's log. A refusal that says an address is not verified means the account is still in the sandbox, or that the sender
is not at the domain you verified.
