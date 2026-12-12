package lib;

public class Report {
  private final Counter counter = new Counter();

  public String line() {
    return "count=" + counter.next();
  }
}
