/** @jest-environment jsdom */
import { fireEvent, render, waitFor } from "@testing-library/react";
import FileUploader from "./FileUploader";

class MockXMLHttpRequest {
  static instances: MockXMLHttpRequest[] = [];

  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 200;
  responseText = JSON.stringify({ files: [], totalFiles: 1 });
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  upload = {
    addEventListener: jest.fn(),
  };

  constructor() {
    MockXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send(body: unknown) {
    this.body = body;
    this.onload?.();
  }
}

describe("FileUploader", () => {
  const OriginalXHR = global.XMLHttpRequest;

  beforeEach(() => {
    MockXMLHttpRequest.instances = [];
    global.XMLHttpRequest = MockXMLHttpRequest as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    global.XMLHttpRequest = OriginalXHR;
  });

  it("sends X-Requested-With: XMLHttpRequest header on upload", async () => {
    const onUploadComplete = jest.fn();
    const { container } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={5 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={onUploadComplete}
      />
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello"], "report.txt", { type: "text/plain" });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledTimes(1));

    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    const xhr = MockXMLHttpRequest.instances[0];
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/courses/course-1/assignments/assign-1/files");
    expect(xhr.headers["X-Requested-With"]).toBe("XMLHttpRequest");
  });

  it("explains a 413 whose body is not JSON", async () => {
    const { container, findByText } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={10 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={jest.fn()}
      />
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    const send = jest
      .spyOn(MockXMLHttpRequest.prototype, "send")
      .mockImplementation(function (this: MockXMLHttpRequest) {
        this.status = 413;
        this.responseText = "Request Entity Too Large";
        this.onload?.();
      });
    fireEvent.change(input, { target: { files: [new File(["x"], "a.txt")] } });

    expect(await findByText(/too large for the server.*one at a time/i)).toBeInTheDocument();
    send.mockRestore();
  });

  it("rejects extensionless files when allowedFileTypes is configured", () => {
    const onUploadComplete = jest.fn();
    const { container, getByText } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={5 * 1024 * 1024}
        allowedFileTypes={[".pdf"]}
        currentFileCount={0}
        onUploadComplete={onUploadComplete}
      />
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["plain"], "README", { type: "text/plain" });

    fireEvent.change(input, { target: { files: [file] } });

    expect(MockXMLHttpRequest.instances).toHaveLength(0);
    expect(getByText(/not allowed/i)).toBeInTheDocument();
  });
});
