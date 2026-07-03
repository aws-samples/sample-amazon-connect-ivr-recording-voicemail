# Amazon Connect IVR recording voicemail

[Amazon Connect](https://aws.amazon.com/connect/) is an easy to use omnichannel cloud contact center that helps companies provide superior customer service at a lower cost. More than 10 years ago, Amazon's retail business needed a contact center that would give our customers personal, dynamic, and natural experiences. We couldn't find one that met our needs, so we built it. We've now made this available for all businesses, and today thousands of companies ranging from 10 to tens of thousands of agents use Amazon Connect to serve millions of customers daily.
Designed from the ground up to be omnichannel, Amazon Connect provides a seamless experience across interactions for your customers and agents. This includes one set of tools for skills-based routing, powerful real-time and historical analytics, and easy-to-use intuitive management tools – all with pay-as-you-go pricing, which means Amazon Connect simplifies contact center operations, improves agent efficiency, and lowers costs. You can set up a contact center in minutes that can scale to support millions of customers.

## Why this project?

In today's fast-paced contact center environment, businesses face the challenge of managing high call volumes while maintaining service quality. A flexible voicemail system can significantly improve both customer experience and agent efficiency. Modern contact centers require a nuanced approach that operates at multiple levels - from queue-wide implementations handling overflow during peak hours to personalized agent-level voicemail boxes ensuring messages reach their intended recipients.

This project demonstrates how to implement a simple yet effective voicemail system in your contact center using Amazon Connect's native automated interaction recording capabilities.

### Architecture

The following diagram illustrates the high-level architecture for the solution:

![Architecture](./assets/architecture.png)

1. The customer places a call, and the conditions to offer voicemail are met
2. Automated interaction recording is enabled, and the required contact attributes are set
3. The caller leaves a voice message; the full recording (including any prior call audio) is stored in the Amazon S3 bucket associated to the Amazon Connect instance
4. An S3 event notification triggers an AWS Lambda function
5. The function confirms the recording is a voicemail, retrieves contact metadata (including the timestamp of when the voicemail flow was entered), trims the audio to remove any call audio that preceded the voicemail, and stores the trimmed recording in a dedicated voicemail S3 bucket
6. A pre-signed URL pointing to the trimmed recording is generated and a Task is created in Amazon Connect
7. The task, which includes the link to the voicemail recording, is routed as an Amazon Connect flow to the intended destination

By primarily leveraging native Amazon Connect features (automated recording, flows, and tasks), this solution maintains simplicity while requiring minimal additional AWS services (S3 Event Notification, Lambda, and a dedicated S3 bucket) to deliver full voicemail functionality.


## Manual deployment

To deploy this solution manually, you will need to create:
- An AWS Lambda function (Node.js 22.x runtime)
- An Amazon S3 bucket for voicemail recordings
- An Amazon S3 event notification on the Connect recordings bucket
- An Amazon Connect flow to capture the customer voicemail
- An Amazon Connect flow to route task notifications to a queue

### 1. Prerequisites

Before deploying this solution you will need to capture a few details from the AWS Console:
1. [Amazon Connect instance ID](https://docs.aws.amazon.com/connect/latest/adminguide/find-instance-arn.html)
2. [Amazon Connect instance alias](https://docs.aws.amazon.com/connect/latest/adminguide/find-instance-name.html)
3. S3 Bucket associated to your Amazon Connect instance - You can find it by navigating to Amazon Connect in the AWS console, selecting your Amazon Connect instance, and choosing Data storage in the left-hand side menu. The Amazon S3 bucket associated to your instance appears under **Call recordings**, and is by default in the form of *amazon-connect-xxxxxxxxxxxx*
4. (Optional) If the Connect recordings S3 bucket is encrypted using a customer-managed KMS key, the ARN of that key
5. (Optional) If you want to encrypt the voicemail recordings bucket with a customer-managed KMS key, the ARN of that key. If not provided, the bucket will use SSE-S3 (AES-256) encryption.

### 2. Create the voicemail recordings S3 bucket

This solution stores trimmed voicemail audio in a dedicated S3 bucket, separate from the Connect recordings bucket. Pre-signed URLs in agent tasks point to this bucket.

1. In the Amazon S3 console, select **Create bucket**
2. Choose a bucket name (e.g. `connect-voicemail-recordings`)
3. Under **Default encryption**, select:
   - **SSE-S3** if not using a customer-managed KMS key (recommended default)
   - **SSE-KMS** and specify your KMS key ARN if using a customer-managed key
4. Ensure **Block all public access** is enabled
5. Select **Create bucket** and note the bucket name and ARN

### 3. Amazon Connect flows

The solution is driven by Amazon Connect flows and the native capability of automated interaction recording. To offer voicemail within a given customer experience, the appropriate logic needs to be deployed. This logic is provided here in its simplest form: a [flow](./voicemail.json) that can be deployed in Amazon Connect for transferring calls requiring to be directed to voicemail. It is designed to operate on a single configuration element - the destination for the notification of a new voicemail. Ideally, you will want to have this destination be dynamic. For example, if a call was offered voicemail because no agents were available in the BasicQueue queue, you might want to consider sending the voicemail notification to that queue.
Additionally, voicemail notifications are also delivered to the intended destination as an Amazon Connect task. When generated, the notifications will be assigned to a flow for delivery, and a basic [voicemail notifications](./voicemail-notifications-routing.json) delivery flow is included in this solution.

#### 3.1 Capture the customer voicemail

1. Download the [sample flow](./voicemail.json) from this repository
2. Within the Amazon Connect console [import the flow](https://docs.aws.amazon.com/connect/latest/adminguide/contact-flow-import-export.html#how-to-import-export-contact-flows) and review its design

> [!IMPORTANT]
> To be detected as a voicemail, a given contact *must have* the following contact attributes set:
> - `voicemail` with a value set to `true`
> - `voicemail-destination` with the ARN of the queue where the task notification should be routed (standard queue or agent queue are supported)
> - `voicemail-start-timestamp` with the UNIX epoch time (in seconds) of when the contact entered the voicemail flow. This is used to trim any prior call audio from the recording.

3. Select the first block, `Set Contact Attributes`, and update the `voicemail-destination` attribute with a queue ARN where the voicemail notifications will be directed.
   - To find a queue ARN within the Amazon Connect console navigate to **Routing** on the left-side and select **Queues**. From here select a given queue and expand the 'Show additional queue information' option.
4. Set the `voicemail-start-timestamp` attribute dynamically to the current UNIX epoch at the point the contact enters the voicemail flow. This can be done by invoking a small Lambda function that returns `Math.floor(Date.now() / 1000)` and storing the result as a contact attribute, or by using any equivalent mechanism available in your flow.
5. **Save and publish** the flow.
6. Navigate to Channels on the left side and select **Phone numbers**. Assign a phone number to the newly created flow.

This flow provides the foundational logic (displayed below) to capture voice messages within an Amazon Connect instance. This logic can be used across an instance to implement voicemail functionality wherever it may make sense for your organisation. It is recommended in future implementations to set `voicemail-destination` dynamically.

![Voicemail flow logic](./assets/flow-logic.png)

This flow leverages the functionality of automated interaction recording within Amazon Connect to capture the customer audio. This can be seen from the `Recording and analytics behaviour` block, which enables **Automated interaction call recording**.

This flow implements the following logic:
1. Four contact attributes are set - `voicemail = true`, `voicemail-destination = <the queue where the notification for a given voicemail will be sent>`, `phoneNumber` (the phone number of the customer), and `voicemail-start-timestamp` (the UNIX epoch time of flow entry). These attributes *are required* in order to be picked up and correctly trimmed as voicemails.
2. A prompt is played. This is the voicemail greeting. You can change it to adapt it to your needs.
3. Automated interaction recording is enabled
4. A *beep* is played to indicate the start of the recording
5. An empty **Get customer input** "holds" the interaction and allows a customer to record up to 60 seconds of audio

![IVR recording](./assets/ivr-recording-crop.png)

#### 3.2 Task routing

For agents or supervisors to receive notifications for new voicemails, this solution utilizes [Amazon Connect Tasks](https://docs.aws.amazon.com/connect/latest/adminguide/tasks.html) to create a routable item and queue it to a chosen destination. When the task is created, it will read the `voicemail-destination` contact attribute set in the previous flow to determine where to route the notification.

1. Download the [Voicemail Routing Flow](./voicemail-notifications-routing.json) from this repository
2. Within the Amazon Connect console [import the flow](https://docs.aws.amazon.com/connect/latest/adminguide/contact-flow-import-export.html#how-to-import-export-contact-flows) and review its design
3. **Save and publish** the flow.
4. Capture the flow ARN, found by selecting the **About this flow** option in the bottom left of the flow editor. This will be used in the next section when you create the AWS Lambda function.


### 4. Create and deploy the AWS Lambda function (Node.js 22.x)

When a new recording lands in the Connect S3 bucket, this function:
1. Extracts the Contact ID from the S3 object key
2. Confirms the contact is a voicemail via `GetContactAttributes`
3. Retrieves the recording start time via `DescribeContact`
4. Calculates the offset between the recording start and `voicemail-start-timestamp`, then trims the WAV file from that point onwards (discarding any call audio that preceded the voicemail)
5. Writes the trimmed recording to the dedicated voicemail S3 bucket
6. Generates a 48-hour pre-signed URL and creates an Amazon Connect task

> [!NOTE]
> If the trim offset would remove 95% or more of the recording, the file is assumed to have started at the voicemail — no trimming is performed and the full recording is used.

1. In the AWS console, navigate to AWS Lambda and select **Create function**
2. Input a function name (e.g. `ConnectVoicemailFunction`), set the runtime to **Node.js 22.x**, set the memory to **512 MB** and the timeout to **60 seconds**, then select **Create function**

> [!NOTE]
> As new runtimes are released and old runtimes are deprecated, the runtime to choose might differ from the one at time of writing. This solution is based on AWS SDK v3 and is designed to be forward-compatible.

3. Once the function has been created, use [index.mjs](./index.mjs) found in this repository to either:
   - Copy and paste the code into the *index.mjs* file of your created Lambda function (recommended)
   - Download and zip *index.mjs* from this repository and use the .zip upload functionality of the AWS Lambda console to upload the file
4. Create the following [environment variables](https://docs.aws.amazon.com/lambda/latest/dg/configuration-envvars.html):
   - Key: `INSTANCE_ID` | Value: The Amazon Connect instance ID captured in Section 1 'Prerequisites'
   - Key: `CONTACT_FLOW_ID` | Value: The flow ID portion of the flow ARN captured in Section 3.2 'Task Routing' (the last segment of the ARN)
   - Key: `VOICEMAIL_BUCKET` | Value: The name of the voicemail recordings bucket created in Section 2
   - Key: `VOICEMAIL_KMS_KEY_ARN` | Value: If the voicemail bucket uses a customer-managed KMS key, its ARN. Leave empty if using SSE-S3.

![Environment variables](./assets/env-variables.png)

5. Note the Lambda function ARN. This will be used in the next section when you create the S3 event notification.
6. Update the [Execution role](https://docs.aws.amazon.com/lambda/latest/dg/permissions-executionrole-update.html) with the following policy. Navigate to the **Configuration** tab, select **Permissions** in the left-hand side menu, and open the execution role by clicking the link under **Role name**. Attach a new inline policy and paste the appropriate JSON below.

#### If not using customer-managed KMS keys

> [!IMPORTANT]
> Replace all placeholder values before applying. This includes:
> - Amazon Connect instance ARN
> - Connect recordings S3 bucket ARN
> - Voicemail recordings S3 bucket ARN
> - Amazon Connect contact flow ID

    {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "ConnectPermissions",
                "Effect": "Allow",
                "Action": [
                    "connect:GetContactAttributes",
                    "connect:DescribeContact",
                    "connect:StartTaskContact"
                ],
                "Resource": [
                    "<your Amazon Connect instance ARN>/contact/*",
                    "<your Amazon Connect instance ARN>/contact-flow/<your voicemail routing flow id>"
                ]
            },
            {
                "Sid": "S3SourceReadPermissions",
                "Effect": "Allow",
                "Action": [
                    "s3:GetObject"
                ],
                "Resource": [
                    "<your Connect recordings S3 bucket ARN>/*"
                ]
            },
            {
                "Sid": "S3VoicemailWritePermissions",
                "Effect": "Allow",
                "Action": [
                    "s3:PutObject",
                    "s3:GetObject"
                ],
                "Resource": [
                    "<your voicemail recordings S3 bucket ARN>/*"
                ]
            }
        ]
    }

#### If using customer-managed KMS keys

> [!IMPORTANT]
> Replace all placeholder values before applying. This includes:
> - Amazon Connect instance ARN
> - Connect recordings S3 bucket ARN
> - Voicemail recordings S3 bucket ARN
> - Amazon Connect contact flow ID
> - KMS key ARN for the Connect recordings bucket (for decryption)
> - KMS key ARN for the voicemail recordings bucket (for encryption)

    {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "ConnectPermissions",
                "Effect": "Allow",
                "Action": [
                    "connect:GetContactAttributes",
                    "connect:DescribeContact",
                    "connect:StartTaskContact"
                ],
                "Resource": [
                    "<your Amazon Connect instance ARN>/contact/*",
                    "<your Amazon Connect instance ARN>/contact-flow/<your voicemail routing flow id>"
                ]
            },
            {
                "Sid": "S3SourceReadPermissions",
                "Effect": "Allow",
                "Action": [
                    "s3:GetObject"
                ],
                "Resource": [
                    "<your Connect recordings S3 bucket ARN>/*"
                ]
            },
            {
                "Sid": "S3VoicemailWritePermissions",
                "Effect": "Allow",
                "Action": [
                    "s3:PutObject",
                    "s3:GetObject"
                ],
                "Resource": [
                    "<your voicemail recordings S3 bucket ARN>/*"
                ]
            },
            {
                "Sid": "KMSDecryptSourceBucket",
                "Effect": "Allow",
                "Action": [
                    "kms:Decrypt",
                    "kms:DescribeKey",
                    "kms:GenerateDataKey"
                ],
                "Resource": "<KMS key ARN for the Connect recordings bucket>"
            },
            {
                "Sid": "KMSEncryptVoicemailBucket",
                "Effect": "Allow",
                "Action": [
                    "kms:Decrypt",
                    "kms:DescribeKey",
                    "kms:GenerateDataKey"
                ],
                "Resource": "<KMS key ARN for the voicemail recordings bucket>"
            }
        ]
    }


### 5. Activate Amazon S3 event notifications

Amazon S3 Event Notifications enables this solution to detect when a new IVR recording is uploaded to the Connect S3 bucket and invoke the Lambda function.

1. In the Amazon S3 console, navigate to the **Connect recordings bucket** (not the voicemail bucket) and select the *Properties* tab.
2. Under the *Event notifications* section, select *Create event notification*.
3. Update the following values under *General Configuration*:
   - **Event Name:** A name of your choice (e.g. `connect-voicemail-s3-event`)
   - **Prefix:** The path to the IVR recording within the bucket, in the format `connect/<instance alias>/CallRecordings/ivr/`. Do not include the bucket name.
   - **Suffix:** `.wav`

![Prefix and suffix](./assets/s3-prefix.png)

4. Update the **Event types** to trigger on 'Put' and 'Multipart upload completed'

![Event types](./assets/event-types.png)

5. Update the **Destination** by selecting 'Enter Lambda function ARN' and specify the ARN of the function created in Section 4.

![Destination](./assets/s3-destination.png)

6. Select **Save changes**

### 6. Test the implementation

With your Amazon Connect flows, Lambda function and S3 event notification in place, you can now test the implementation.

1. Dial the phone number associated to the flow in Section 3.1 'Capture the customer voicemail'. Leave a voicemail after the beep.
2. Open the Amazon Connect CCP and accept the incoming Task. Select the URL within the Task to download the voicemail recording. The recording should contain only the voicemail message, with any prior call audio removed.
   - Note: Ensure the [routing profile](https://docs.aws.amazon.com/connect/latest/adminguide/routing-profiles.html) associated to your user can accept tasks from the queue you chose as the destination for this voicemail.

## Automated deployment

For convenience, a CloudFormation template is provided for a more streamlined deployment.

### CloudFormation template

The template creates the following resources:
- A dedicated **voicemail recordings S3 bucket** (encrypted with SSE-S3 by default, or a customer-managed KMS key if provided)
- The **VoicemailProcessor** Lambda function with all required IAM permissions
- The **Voicemail Notifications Routing** Amazon Connect contact flow
- An S3 event notification (via a custom resource) on the Connect recordings bucket

1. Download [template](./ivr-voicemail.yaml) and navigate to AWS CloudFormation in the AWS console.

2. Choose **Create stack** and select **With new resources (standard)**.

3. Upload the template downloaded at step 1 and select **Next**

4. Enter a stack name and fill in the following parameters:

   | Parameter | Description |
   |-----------|-------------|
   | `ConnectInstanceAlias` | The alias of the Amazon Connect instance |
   | `ConnectInstanceArn` | The ARN of the Amazon Connect instance |
   | `RecordingsBucketName` | The name of the existing S3 bucket associated to the Amazon Connect instance |
   | `KMSKeyArn` | (Optional) ARN of the customer-managed KMS key used to encrypt the **Connect recordings** bucket. Leave empty if not applicable. |
   | `VoicemailBucketKMSKeyArn` | (Optional) ARN of the customer-managed KMS key to use for the **voicemail recordings** bucket. Leave empty to use SSE-S3 (AES-256). |

5. Continue with the steps to create the stack. Once complete, note the `VoicemailRecordingsBucketName` value from the stack Outputs — this is where trimmed voicemail recordings will be stored.

6. Download the [sample flow](./voicemail.json) from this repository
7. Within the Amazon Connect console [import the flow](https://docs.aws.amazon.com/connect/latest/adminguide/contact-flow-import-export.html#how-to-import-export-contact-flows) and review its design

> [!IMPORTANT]
> To be detected as a voicemail, a given contact *must have* the following contact attributes set:
> - `voicemail` with a value set to `true`
> - `voicemail-destination` with the ARN of the queue where the task notification should be routed (standard queue or agent queue are supported)
> - `voicemail-start-timestamp` with the UNIX epoch time (in seconds) of when the contact entered the voicemail flow

8. Select the first block, `Set Contact Attributes`, and update the `voicemail-destination` attribute with a queue ARN where the voicemail notifications will be directed.
   - To find a queue ARN within the Amazon Connect console navigate to **Routing** on the left-side and select **Queues**. From here select a given queue and expand the 'Show additional queue information' option.
9. Ensure `voicemail-start-timestamp` is set dynamically at the point the contact enters the voicemail flow (see Section 3.1 for details).
10. **Save and publish** the flow.
11. Navigate to Channels on the left side and select **Phone numbers**. Assign a phone number to the newly created flow.

### Test the implementation

With your Amazon Connect flows, Lambda function and S3 event notification in place, you can now test the implementation.

1. Dial the phone number associated to the flow at step 11 above. Leave a voicemail after the beep.
2. Open the Amazon Connect CCP and accept the incoming Task. Select the URL within the Task to download the voicemail recording. The recording should contain only the voicemail message, with any prior call audio removed.
   - Note: Ensure the [routing profile](https://docs.aws.amazon.com/connect/latest/adminguide/routing-profiles.html) associated to your user can accept tasks from the queue you chose as the destination for this voicemail.

## Roadmap
- Add transcription of the voicemail to the task

## Support
Opening an issue in the Github project is the only path to report issues, ask for help, or log a feature request.

## Authors and acknowledgment
This solution was authored by Aurelien Plancque, Senior Specialised Solutions Architect at Amazon Web Services. Documentation produced by Aurelien Plancque, Mark Macdonald (Specialised Technical Account Manager at Amazon Web Services) and Arie Hazekamp.

## License
MIT-0
